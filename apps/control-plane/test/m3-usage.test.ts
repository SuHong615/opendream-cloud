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
  cost: number;
  requestId?: string;
}): string {
  const id = randomId();
  const now = Date.now();
  harness.ctx.sqlite
    .query(
      `INSERT INTO usage_records (id, org_id, user_id, team_id, request_id, tokens_input, tokens_output, tokens_reasoning,
        cost_usd, occurred_at, ingested_at) VALUES (?, ?, ?, ?, ?, 100, 50, 0, ?, ?, ?)`,
    )
    .run(id, input.orgId, input.userId, input.teamId, input.requestId ?? randomId(), String(input.cost), now, now);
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
