// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { devLogin, headers, setupHarness, type AuthSession, type TestHarness } from "./helpers/app";
import { randomId } from "../src/lib/crypto";
import { backfillLegacyRoles, backfillUsageTeam } from "../src/db/backfill-m3";
import {
  attributeUsageRow,
  billingAttribution,
  groupUsage,
  loadAttributionContext,
  loadUsageRows,
} from "../src/services/usage";

/**
 * P0-M3 cost attribution:
 *   - 3 teams + an unattributed row aggregate to 100% attribution;
 *   - NULL team_id falls back to the tenant default team and is flagged;
 *   - team_admin sees only its team, auditor sees the org, viewer is refused;
 *   - legacy role + usage team backfills are idempotent.
 */
let harness: TestHarness;
let app: FastifyInstance;

const email = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;

async function invite(admin: AuthSession, role: string): Promise<AuthSession> {
  const address = email(`m3u-${role}`);
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/organizations/current/members",
    headers: headers(admin),
    payload: { email: address, role },
  });
  expect(response.statusCode).toBe(201);
  return devLogin(app, address);
}

async function createTeam(admin: AuthSession, name: string): Promise<string> {
  const response = await app.inject({ method: "POST", url: "/api/v1/teams", headers: headers(admin), payload: { name } });
  expect(response.statusCode).toBe(201);
  return (response.json() as { id: string }).id;
}

function insertUsage(input: {
  orgId: string;
  userId: string;
  teamId: string | null;
  workspaceId?: string | null;
  modelId?: string | null;
  cost: number;
  requestId?: string;
  occurredAt?: number;
}): string {
  const id = randomId();
  const now = Date.now();
  harness.ctx.sqlite
    .query(
      `INSERT INTO usage_records (id, org_id, user_id, workspace_id, team_id, model_id, request_id, tokens_input,
        tokens_output, tokens_reasoning, cost_usd, occurred_at, ingested_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 100, 50, 0, ?, ?, ?)`,
    )
    .run(
      id,
      input.orgId,
      input.userId,
      input.workspaceId ?? null,
      input.teamId,
      input.modelId ?? null,
      input.requestId ?? randomId(),
      String(input.cost),
      input.occurredAt ?? now,
      now,
    );
  return id;
}

beforeAll(async () => {
  harness = await setupHarness({ MOCK_PROVISION_MS: "5" });
  app = harness.app;
});

afterAll(async () => {
  await harness.close();
});

describe("M3 usage / cost attribution", () => {
  test("M3-USAGE-01 three-team aggregation is 100% attributed and NULL team falls back to default", async () => {
    const admin = await devLogin(app, email("usage-admin"));
    const teamA = await createTeam(admin, "Usage A");
    const teamB = await createTeam(admin, "Usage B");
    const teamC = await createTeam(admin, "Usage C");
    const defaultTeam = harness.ctx.sqlite
      .query<{ id: string }, [string]>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE")
      .get(admin.orgId)!.id;

    insertUsage({ orgId: admin.orgId, userId: admin.userId, teamId: teamA, cost: 1 });
    insertUsage({ orgId: admin.orgId, userId: admin.userId, teamId: teamB, cost: 2 });
    insertUsage({ orgId: admin.orgId, userId: admin.userId, teamId: teamC, cost: 3 });
    insertUsage({ orgId: admin.orgId, userId: admin.userId, teamId: null, cost: 4 });

    const usage = await app.inject({
      method: "GET",
      url: "/api/v1/usage?group_by=team",
      headers: { cookie: admin.cookie },
    });
    expect(usage.statusCode).toBe(200);
    const body = usage.json() as {
      summary: { requests: number; cost_usd: string };
      items: Array<{ team_id: string; requests: number; cost_usd: string; unattributed: boolean }>;
      attribution: { unattributed_requests: number; unattributed_cost_usd: string; default_team_id: string };
    };
    expect(body.summary.requests).toBe(4);
    expect(Number(body.summary.cost_usd)).toBe(10);
    expect(body.items).toHaveLength(4);
    const sum = body.items.reduce((cost, item) => cost + Number(item.cost_usd), 0);
    expect(sum).toBe(10);
    const defaultGroup = body.items.find((item) => item.team_id === defaultTeam)!;
    expect(defaultGroup.cost_usd).toBe("4.000000");
    expect(defaultGroup.unattributed).toBe(true);
    expect(body.attribution.unattributed_requests).toBe(1);
    expect(Number(body.attribution.unattributed_cost_usd)).toBe(4);

    // group_by=user / model also work and stay attributable
    const byUser = await app.inject({ method: "GET", url: "/api/v1/usage?group_by=user", headers: { cookie: admin.cookie } });
    expect((byUser.json() as { items: unknown[] }).items).toHaveLength(1);
    const byModel = await app.inject({ method: "GET", url: "/api/v1/usage?group_by=model", headers: { cookie: admin.cookie } });
    expect((byModel.json() as { summary: { requests: number } }).summary.requests).toBe(4);
  });

  test("M3-USAGE-02 billing attribution scopes team_admin to its team, auditor org-wide, viewer denied", async () => {
    const admin = await devLogin(app, email("billing-admin"));
    const teamA = await createTeam(admin, "Billing A");
    const teamB = await createTeam(admin, "Billing B");
    const teamAdmin = await invite(admin, "team_admin");
    const auditor = await invite(admin, "auditor");
    const viewer = await invite(admin, "viewer");
    // invite() enrolls into the default team; drop that membership so the team_admin scope is
    // exactly one team for the assertion below.
    const defaultTeam = harness.ctx.sqlite
      .query<{ id: string }, [string]>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE")
      .get(admin.orgId)!.id;
    await app.inject({
      method: "DELETE",
      url: `/api/v1/teams/${defaultTeam}/members/${teamAdmin.userId}`,
      headers: headers(admin),
    });
    const addTeamAdmin = await app.inject({
      method: "POST",
      url: `/api/v1/teams/${teamA}/members`,
      headers: headers(admin),
      payload: { user_id: teamAdmin.userId, role: "team_admin" },
    });
    expect(addTeamAdmin.statusCode).toBe(201);
    insertUsage({ orgId: admin.orgId, userId: admin.userId, teamId: teamA, cost: 1.5 });
    insertUsage({ orgId: admin.orgId, userId: admin.userId, teamId: teamB, cost: 2.5 });
    insertUsage({ orgId: admin.orgId, userId: admin.userId, teamId: null, cost: 0.5 });

    const adminReport = await app.inject({ method: "GET", url: "/api/v1/billing/attribution", headers: { cookie: admin.cookie } });
    expect(adminReport.statusCode).toBe(200);
    const adminBody = adminReport.json() as {
      totals: { cost_usd: string; requests: number };
      by_team: Array<{ team_id: string; cost_usd: string; unattributed: boolean }>;
      by_user: Array<{ user_id: string }>;
      unattributed: { cost_usd: string };
    };
    expect(Number(adminBody.totals.cost_usd)).toBeCloseTo(4.5, 6);
    const teamSum = adminBody.by_team.reduce((cost, team) => cost + Number(team.cost_usd), 0);
    expect(teamSum).toBeCloseTo(4.5, 6);
    expect(adminBody.by_team).toHaveLength(3);
    expect(adminBody.by_team.find((team) => team.unattributed)?.cost_usd).toBe("0.500000");
    expect(adminBody.by_user).toHaveLength(1);

    const teamReport = await app.inject({ method: "GET", url: "/api/v1/billing/attribution", headers: { cookie: teamAdmin.cookie } });
    expect(teamReport.statusCode).toBe(200);
    const teamBody = teamReport.json() as {
      scope: { kind: string };
      totals: { cost_usd: string };
      by_team: Array<{ team_id: string }>;
    };
    expect(teamBody.scope.kind).toBe("team");
    expect(teamBody.by_team).toHaveLength(1);
    expect(teamBody.by_team[0]!.team_id).toBe(teamA);
    expect(Number(teamBody.totals.cost_usd)).toBeCloseTo(1.5, 6);

    const auditorReport = await app.inject({ method: "GET", url: "/api/v1/billing/attribution", headers: { cookie: auditor.cookie } });
    expect(auditorReport.statusCode).toBe(200);
    expect((auditorReport.json() as { scope: { kind: string } }).scope.kind).toBe("org");

    const viewerReport = await app.inject({ method: "GET", url: "/api/v1/billing/attribution", headers: { cookie: viewer.cookie } });
    expect(viewerReport.statusCode).toBe(403);
  });

  test("D8-USAGE-01 every group_by returns an explicit structure and workspace keeps unattributed rows", async () => {
    const adminEmail = email("usage-group-admin");
    const admin = await devLogin(app, adminEmail);
    const defaultTeam = harness.ctx.sqlite
      .query<{ id: string }, [string]>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE")
      .get(admin.orgId)!.id;
    const workspaceA = randomId();
    const from = "2025-02-01T00:00:00.000Z";
    const to = "2025-02-03T00:00:00.000Z";
    const query = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;

    insertUsage({
      orgId: admin.orgId,
      userId: admin.userId,
      teamId: defaultTeam,
      workspaceId: workspaceA,
      modelId: "model-a",
      cost: 1.25,
      occurredAt: Date.parse("2025-02-02T05:06:07.000Z"),
    });
    insertUsage({
      orgId: admin.orgId,
      userId: admin.userId,
      teamId: defaultTeam,
      workspaceId: workspaceA,
      modelId: "model-b",
      cost: 2.5,
      occurredAt: Date.parse("2025-02-02T06:07:08.000Z"),
    });
    insertUsage({
      orgId: admin.orgId,
      userId: admin.userId,
      teamId: defaultTeam,
      workspaceId: null,
      modelId: "model-a",
      cost: 3,
      occurredAt: Date.parse("2025-02-02T07:08:09.000Z"),
    });

    type GroupItem = {
      key: string;
      org_id?: string;
      team_id?: string;
      user_id?: string;
      email?: string | null;
      model_id?: string;
      workspace_id?: string;
      bucket?: string;
      unattributed?: boolean;
      requests: number;
      tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
      cost_usd: string;
    };
    type UsageBody = {
      group_by: string;
      summary: { requests: number; cost_usd: string };
      items: GroupItem[];
    };
    async function usage(groupBy: string): Promise<UsageBody> {
      const response = await app.inject({
        method: "GET",
        url: `/api/v1/usage?${query}&group_by=${groupBy}`,
        headers: { cookie: admin.cookie },
      });
      expect(response.statusCode).toBe(200);
      return response.json() as UsageBody;
    }

    const org = await usage("org");
    expect(org.group_by).toBe("org");
    expect(org.summary).toMatchObject({ requests: 3, cost_usd: "6.750000" });
    expect(org.items).toHaveLength(1);
    expect(org.items[0]).toMatchObject({
      key: `org:${admin.orgId}`,
      org_id: admin.orgId,
      requests: 3,
      cost_usd: "6.750000",
    });

    const team = await usage("team");
    expect(team.items).toHaveLength(1);
    expect(team.items[0]).toMatchObject({ team_id: defaultTeam, requests: 3, cost_usd: "6.750000" });

    const user = await usage("user");
    expect(user.items).toHaveLength(1);
    expect(user.items[0]).toMatchObject({ user_id: admin.userId, email: adminEmail, requests: 3, cost_usd: "6.750000" });

    const model = await usage("model");
    expect(model.items).toHaveLength(2);
    expect(model.items.find((item) => item.model_id === "model-a")).toMatchObject({ requests: 2, cost_usd: "4.250000" });
    expect(model.items.find((item) => item.model_id === "model-b")).toMatchObject({ requests: 1, cost_usd: "2.500000" });

    const workspace = await usage("workspace");
    expect(workspace.items).toHaveLength(2);
    expect(workspace.items.find((item) => item.workspace_id === workspaceA)).toMatchObject({
      workspace_id: workspaceA,
      unattributed: false,
      requests: 2,
      cost_usd: "3.750000",
    });
    expect(workspace.items.find((item) => item.workspace_id === "unattributed")).toMatchObject({
      workspace_id: "unattributed",
      unattributed: true,
      requests: 1,
      cost_usd: "3.000000",
    });
    const workspaceDetailSum = workspace.items.reduce((cost, item) => cost + Number(item.cost_usd), 0);
    expect(workspaceDetailSum).toBeCloseTo(Number(org.items[0]!.cost_usd), 6);

    const day = await usage("day");
    expect(day.items).toHaveLength(1);
    expect(day.items[0]).toMatchObject({ bucket: "2025-02-02T00:00:00.000Z", requests: 3, cost_usd: "6.750000" });

    const hour = await usage("hour");
    expect(hour.items).toHaveLength(3);
    expect(new Set(hour.items.map((item) => item.bucket))).toEqual(new Set([
      "2025-02-02T05:00:00.000Z",
      "2025-02-02T06:00:00.000Z",
      "2025-02-02T07:00:00.000Z",
    ]));

    const none = await usage("none");
    expect(none.items).toEqual([]);

    const dbRows = harness.ctx.sqlite
      .query<{ workspace_id: string | null; cost_usd: string }, [string]>(
        "SELECT workspace_id, cost_usd FROM usage_records WHERE org_id = ? ORDER BY occurred_at",
      )
      .all(admin.orgId);
    expect(dbRows).toHaveLength(3);
    const nullWorkspaceRows = dbRows.filter((row) => row.workspace_id === null);
    expect(nullWorkspaceRows).toHaveLength(1);
    expect(Number(nullWorkspaceRows[0]!.cost_usd)).toBe(3);

    const invalid = await app.inject({
      method: "GET",
      url: `/api/v1/usage?${query}&group_by=workspace_typo`,
      headers: { cookie: admin.cookie },
    });
    expect(invalid.statusCode).toBe(400);
    expect((invalid.json() as { error: { code: string } }).error.code).toBe("validation_failed");
  });
  test("M3-BACKFILL-01 legacy roles and usage team_id normalize idempotently", async () => {
    const admin = await devLogin(app, email("backfill-admin"));
    const owner = await invite(admin, "viewer");
    const defaultTeam = harness.ctx.sqlite
      .query<{ id: string }, [string]>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE")
      .get(admin.orgId)!.id;

    harness.ctx.sqlite.query("UPDATE memberships SET role = 'owner' WHERE user_id = ?").run(owner.userId);
    harness.ctx.sqlite.query("UPDATE memberships SET role = 'admin' WHERE user_id = ?").run(admin.userId);
    harness.ctx.sqlite.query("UPDATE memberships SET role = 'member' WHERE user_id = ?").run(admin.userId);

    const first = await backfillLegacyRoles(harness.ctx.dbPort);
    expect(first.orgAdmins + first.builders).toBeGreaterThanOrEqual(2);
    const second = await backfillLegacyRoles(harness.ctx.dbPort);
    expect(second).toEqual({ orgAdmins: 0, builders: 0 });
    const roles = harness.ctx.sqlite
      .query<{ role: string }, [string]>("SELECT role FROM memberships WHERE user_id = ?")
      .all(owner.userId);
    expect(roles.map((row) => row.role)).toEqual(["org_admin"]);

    const usageId = insertUsage({ orgId: admin.orgId, userId: admin.userId, teamId: null, cost: 0.25 });
    const usageFirst = await backfillUsageTeam(harness.ctx.dbPort);
    expect(usageFirst.updated).toBeGreaterThanOrEqual(1);
    const usageSecond = await backfillUsageTeam(harness.ctx.dbPort);
    expect(usageSecond.updated).toBe(0);
    const row = harness.ctx.sqlite
      .query<{ team_id: string | null }, [string]>("SELECT team_id FROM usage_records WHERE id = ?")
      .get(usageId)!;
    expect(row.team_id).toBe(defaultTeam);
  });
  test("M3-USAGE-03 explicit default-team and NULL-team rows fold into one unattributed group", async () => {
    const admin = await devLogin(app, email("usage-merge-admin"));
    const defaultTeam = harness.ctx.sqlite
      .query<{ id: string }, [string]>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE")
      .get(admin.orgId)!.id;

    // one row already assigned to the default team, one row missing team_id entirely
    insertUsage({ orgId: admin.orgId, userId: admin.userId, teamId: defaultTeam, cost: 1.25 });
    insertUsage({ orgId: admin.orgId, userId: admin.userId, teamId: null, cost: 2.75 });

    const scope = { kind: "org" as const, teamIds: [], userId: admin.userId };
    const attribution = await loadAttributionContext(harness.ctx, admin.orgId);
    const raw = await loadUsageRows(harness.ctx, admin.orgId, 0, Date.now() + 1000, scope);
    const attributed = raw.map((row) => attributeUsageRow(row, attribution));

    const teams = groupUsage(attributed, "team", new Map());
    expect(teams).toHaveLength(1);
    expect(teams[0]!.team_id).toBe(defaultTeam);
    expect(teams[0]!.requests).toBe(2);
    expect(Number(teams[0]!.cost_usd)).toBeCloseTo(4, 6);
    expect(teams[0]!.unattributed).toBe(true);

    const billing = await billingAttribution(harness.ctx, admin.orgId, attributed, scope);
    expect(billing.byTeam).toHaveLength(1);
    expect(billing.byTeam[0]!.team_id).toBe(defaultTeam);
    expect(billing.byTeam[0]!.unattributed).toBe(true);
    expect(billing.byTeam[0]!.requests).toBe(2);
    expect(Number(billing.byTeam[0]!.cost_usd)).toBeCloseTo(4, 6);
    expect(billing.totals.cost).toBeCloseTo(4, 6);
    expect(billing.unattributed.requests).toBe(1);
    expect(Number(billing.unattributed.cost_usd)).toBeCloseTo(2.75, 6);
  });
});
