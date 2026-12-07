// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import {
  devLogin,
  grantWorkspaceEntitlement,
  headers,
  setupHarness,
  type AuthSession,
  type TestHarness,
} from "./helpers/app";

let harness: TestHarness;
let app: FastifyInstance;

beforeAll(async () => {
  harness = await setupHarness({ MOCK_PROVISION_MS: "5" });
  app = harness.app;
});

afterAll(async () => {
  await harness.close();
});

const email = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;

type Role = "org_admin" | "team_admin" | "builder" | "operator" | "viewer" | "auditor";
type EntitlementState = "pending" | "active" | "revoked";

interface ErrorBody {
  error: {
    code: string;
    reason?: string;
    details?: Record<string, unknown>;
  };
}

async function inviteRole(admin: AuthSession, role: Role): Promise<AuthSession> {
  const address = email(`m4a-${role}`);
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
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/teams",
    headers: headers(admin),
    payload: { name },
  });
  expect(response.statusCode).toBe(201);
  return (response.json() as { id: string }).id;
}

async function addTeamMember(
  admin: AuthSession,
  teamId: string,
  session: AuthSession,
  role: "team_admin" | "member" | "viewer",
): Promise<void> {
  const response = await app.inject({
    method: "POST",
    url: `/api/v1/teams/${teamId}/members`,
    headers: headers(admin),
    payload: { email: session.email, role },
  });
  expect(response.statusCode).toBe(201);
}

function defaultTeamId(orgId: string): string {
  const row = harness.ctx.sqlite
    .query<{ id: string }, [string]>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE LIMIT 1")
    .get(orgId);
  if (!row) throw new Error("default team not found");
  return row.id;
}

function setQuotas(
  orgId: string,
  teamId: string,
  input: { teamWorkspaces?: number; teamBudget?: number; orgWorkspaces?: number } = {},
): void {
  const now = Date.now();
  const orgWorkspaces = input.orgWorkspaces ?? 10;
  harness.ctx.sqlite
    .query(
      `INSERT INTO org_quotas (org_id, workspaces, members, budget_usd, mcp_servers, updated_at)
       VALUES (?, ?, 50, 100, 20, ?)
       ON CONFLICT(org_id) DO UPDATE SET workspaces = excluded.workspaces, updated_at = excluded.updated_at`,
    )
    .run(orgId, orgWorkspaces, now);
  harness.ctx.sqlite
    .query(
      `INSERT INTO team_quotas (team_id, org_id, workspaces, members, budget_usd, mcp_servers, updated_at)
       VALUES (?, ?, ?, 50, ?, 20, ?)
       ON CONFLICT(team_id) DO UPDATE SET workspaces = excluded.workspaces, budget_usd = excluded.budget_usd,
         updated_at = excluded.updated_at`,
    )
    .run(teamId, orgId, input.teamWorkspaces ?? 10, input.teamBudget ?? 100, now);
}

function resetEntitlement(id: string, state: EntitlementState): void {
  const now = Date.now();
  harness.ctx.sqlite
    .query(
      `UPDATE workspace_entitlements
          SET state = ?, always_on = 0, requested_at = ?,
              decided_at = CASE WHEN ? = 'pending' THEN NULL ELSE ? END,
              decided_by = CASE WHEN ? = 'pending' THEN NULL ELSE decided_by END,
              revoked_at = CASE WHEN ? = 'revoked' THEN ? ELSE NULL END,
              revoke_reason = CASE WHEN ? = 'revoked' THEN 'reset' ELSE NULL END,
              updated_at = ?
        WHERE id = ?`,
    )
    .run(state, now, state, now, state, state, now, state, now, id);
}

function deniedAuditCount(resourceId: string): number {
  const row = harness.ctx.sqlite
    .query<{ c: number }, [string]>(
      "SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'authz.denied' AND resource_id = ?",
    )
    .get(resourceId);
  return Number(row?.c ?? 0);
}

function auditCount(action: string, resourceId?: string): number {
  const row = resourceId
    ? harness.ctx.sqlite
        .query<{ c: number }, [string, string]>(
          "SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND resource_id = ?",
        )
        .get(action, resourceId)
    : harness.ctx.sqlite
        .query<{ c: number }, [string]>("SELECT COUNT(*) AS c FROM audit_logs WHERE action = ?")
        .get(action);
  return Number(row?.c ?? 0);
}

async function waitForWorkspaceState(session: AuthSession, workspaceId: string, expected: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${workspaceId}`,
      headers: { cookie: session.cookie },
    });
    if (response.statusCode === 200 && (response.json() as { state: string }).state === expected) return;
    await Bun.sleep(10);
  }
  throw new Error(`workspace ${workspaceId} did not reach ${expected}`);
}

describe("P0-M4a workspace entitlement API", () => {
  test("M4A-ROLE six-role matrix across all entitlement endpoints", async () => {
    const admin = await devLogin(app, email("m4a-role-admin"));
    const sessions: Record<Role, AuthSession> = {
      org_admin: admin,
      team_admin: await inviteRole(admin, "team_admin"),
      builder: await inviteRole(admin, "builder"),
      operator: await inviteRole(admin, "operator"),
      viewer: await inviteRole(admin, "viewer"),
      auditor: await inviteRole(admin, "auditor"),
    };
    const teamId = defaultTeamId(admin.orgId);
    setQuotas(admin.orgId, teamId);

    const listStatus = { org_admin: 200, team_admin: 200, builder: 403, operator: 403, viewer: 403, auditor: 200 };
    const meStatus = { org_admin: 200, team_admin: 404, builder: 404, operator: 403, viewer: 403, auditor: 404 };
    for (const [role, session] of Object.entries(sessions) as Array<[Role, AuthSession]>) {
      const list = await app.inject({ method: "GET", url: "/api/v1/workspace-entitlements", headers: { cookie: session.cookie } });
      expect(list.statusCode).toBe(listStatus[role]);
      const me = await app.inject({ method: "GET", url: "/api/v1/workspace-entitlements/me", headers: { cookie: session.cookie } });
      expect(me.statusCode).toBe(meStatus[role]);
    }

    for (const [role, session] of Object.entries(sessions) as Array<[Role, AuthSession]>) {
      const applied = await app.inject({
        method: "POST",
        url: "/api/v1/workspace-entitlements",
        headers: headers(session),
        payload: {},
      });
      expect(applied.statusCode).toBe(role === "builder" ? 201 : role === "org_admin" ? 409 : 403);
      if (role === "builder") {
        const withdrawn = await app.inject({
          method: "DELETE",
          url: `/api/v1/workspace-entitlements/${(applied.json() as { id: string }).id}`,
          headers: headers(session),
        });
        expect(withdrawn.statusCode).toBe(204);
      }
    }

    const applicant = sessions.builder;
    const target = await grantWorkspaceEntitlement(harness.ctx, applicant, { state: "pending" });

    const approveStatus = { org_admin: 200, team_admin: 200, builder: 403, operator: 403, viewer: 403, auditor: 403 };
    for (const [role, session] of Object.entries(sessions) as Array<[Role, AuthSession]>) {
      resetEntitlement(target.id, "pending");
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/workspace-entitlements/${target.id}/approve`,
        headers: headers(session),
        payload: {},
      });
      expect(response.statusCode).toBe(approveStatus[role]);
    }

    const rejectStatus = { org_admin: 200, team_admin: 200, builder: 403, operator: 403, viewer: 403, auditor: 403 };
    for (const [role, session] of Object.entries(sessions) as Array<[Role, AuthSession]>) {
      resetEntitlement(target.id, "pending");
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/workspace-entitlements/${target.id}/reject`,
        headers: headers(session),
        payload: { reason: "role matrix" },
      });
      expect(response.statusCode).toBe(rejectStatus[role]);
    }

    const revokeStatus = { org_admin: 200, team_admin: 200, builder: 403, operator: 403, viewer: 403, auditor: 403 };
    for (const [role, session] of Object.entries(sessions) as Array<[Role, AuthSession]>) {
      resetEntitlement(target.id, "active");
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/workspace-entitlements/${target.id}/revoke`,
        headers: headers(session),
        payload: { reason: "role matrix" },
      });
      expect(response.statusCode).toBe(revokeStatus[role]);
    }

    const deleteStatus = { org_admin: 403, team_admin: 403, builder: 204, operator: 403, viewer: 403, auditor: 403 };
    for (const [role, session] of Object.entries(sessions) as Array<[Role, AuthSession]>) {
      resetEntitlement(target.id, "pending");
      const response = await app.inject({
        method: "DELETE",
        url: `/api/v1/workspace-entitlements/${target.id}`,
        headers: headers(session),
      });
      expect(response.statusCode).toBe(deleteStatus[role]);
    }

    const patchStatus = { org_admin: 200, team_admin: 403, builder: 403, operator: 403, viewer: 403, auditor: 403 };
    for (const [role, session] of Object.entries(sessions) as Array<[Role, AuthSession]>) {
      resetEntitlement(target.id, "active");
      const response = await app.inject({
        method: "PATCH",
        url: `/api/v1/workspace-entitlements/${target.id}`,
        headers: headers(session),
        payload: { always_on: true },
      });
      expect(response.statusCode).toBe(patchStatus[role]);
      if (role === "org_admin") {
        expect((response.json() as { always_on: boolean }).always_on).toBe(true);
      }
    }

    const me = await app.inject({ method: "GET", url: "/api/v1/workspace-entitlements/me", headers: { cookie: applicant.cookie } });
    expect(me.statusCode).toBe(200);
    const meBody = me.json() as { state: string; team_name: string };
    expect(meBody.state).toBe("active");
    expect(meBody.team_name).toBeString();
    expect(auditCount("workspace_entitlement.approved", target.id)).toBeGreaterThan(0);
    expect(auditCount("workspace_entitlement.rejected", target.id)).toBeGreaterThan(0);
    expect(auditCount("workspace_entitlement.revoked", target.id)).toBeGreaterThan(0);
    expect(auditCount("workspace_entitlement.always_on.updated", target.id)).toBeGreaterThan(0);
  });

  test("M4A-TEAM team_admin cannot view or decide another team, cross-tenant IDs are 404", async () => {
    const admin = await devLogin(app, email("m4a-scope-admin"));
    const teamAdmin = await inviteRole(admin, "team_admin");
    const applicant = await inviteRole(admin, "builder");
    const teamA = await createTeam(admin, "Team A");
    const teamB = await createTeam(admin, "Team B");
    await addTeamMember(admin, teamA, teamAdmin, "team_admin");
    await addTeamMember(admin, teamA, admin, "team_admin");
    await addTeamMember(admin, teamB, applicant, "member");
    const target = await grantWorkspaceEntitlement(harness.ctx, applicant, { teamId: teamB, state: "pending" });

    const listOwn = await app.inject({
      method: "GET",
      url: "/api/v1/workspace-entitlements",
      headers: { cookie: teamAdmin.cookie },
    });
    expect(listOwn.statusCode).toBe(200);
    expect((listOwn.json() as { items: Array<{ id: string }> }).items.some((item) => item.id === target.id)).toBe(false);

    const listOther = await app.inject({
      method: "GET",
      url: `/api/v1/workspace-entitlements?team_id=${teamB}`,
      headers: { cookie: teamAdmin.cookie },
    });
    expect(listOther.statusCode).toBe(403);
    expect((listOther.json() as ErrorBody).error.details?.reason).toBe("team_scope");

    const approveOther = await app.inject({
      method: "POST",
      url: `/api/v1/workspace-entitlements/${target.id}/approve`,
      headers: headers(teamAdmin),
      payload: {},
    });
    expect(approveOther.statusCode).toBe(403);
    expect(deniedAuditCount(target.id)).toBeGreaterThanOrEqual(1);
    const teamDeniedAudit = harness.ctx.sqlite
      .query<{ c: number }, [string]>(
        "SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'authz.denied' AND resource_type = 'team' AND resource_id = ?",
      )
      .get(teamB);
    expect(Number(teamDeniedAudit?.c ?? 0)).toBeGreaterThanOrEqual(1);

    const otherTenant = await devLogin(app, email("m4a-other-tenant"));
    const otherTeam = defaultTeamId(otherTenant.orgId);
    const otherTarget = await grantWorkspaceEntitlement(harness.ctx, otherTenant, { state: "pending" });
    const crossTeam = await app.inject({
      method: "GET",
      url: `/api/v1/workspace-entitlements?team_id=${otherTeam}`,
      headers: { cookie: admin.cookie },
    });
    expect(crossTeam.statusCode).toBe(404);

    for (const request of [
      { method: "POST" as const, url: `/api/v1/workspace-entitlements/${otherTarget.id}/approve`, payload: {} },
      { method: "POST" as const, url: `/api/v1/workspace-entitlements/${otherTarget.id}/revoke`, payload: { reason: "cross" } },
      { method: "PATCH" as const, url: `/api/v1/workspace-entitlements/${otherTarget.id}`, payload: { always_on: true } },
      { method: "DELETE" as const, url: `/api/v1/workspace-entitlements/${otherTarget.id}` },
    ]) {
      const response = await app.inject({ ...request, headers: headers(admin) });
      expect(response.statusCode).toBe(404);
    }
  });

  test("M4A-UNIQUE concurrent applications create one pending row and active blocks reapply", async () => {
    const admin = await devLogin(app, email("m4a-unique-admin"));
    const builder = await inviteRole(admin, "builder");
    const apply = () =>
      app.inject({
        method: "POST",
        url: "/api/v1/workspace-entitlements",
        headers: headers(builder),
        payload: {},
      });

    const [first, second] = await Promise.all([apply(), apply()]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([201, 409]);
    const pending = harness.ctx.sqlite
      .query<{ c: number }, [string, string]>(
        "SELECT COUNT(*) AS c FROM workspace_entitlements WHERE org_id = ? AND user_id = ? AND state = 'pending'",
      )
      .get(admin.orgId, builder.userId)!;
    expect(pending.c).toBe(1);

    const third = await apply();
    expect(third.statusCode).toBe(409);
    const row = harness.ctx.sqlite
      .query<{ id: string }, [string, string]>(
        "SELECT id FROM workspace_entitlements WHERE org_id = ? AND user_id = ? AND state = 'pending'",
      )
      .get(admin.orgId, builder.userId)!;
    const approved = await app.inject({
      method: "POST",
      url: `/api/v1/workspace-entitlements/${row.id}/approve`,
      headers: headers(admin),
      payload: {},
    });
    expect(approved.statusCode).toBe(200);
    const afterActive = await apply();
    expect(afterActive.statusCode).toBe(409);
  });

  test("M4A-GATE create/start require active entitlement; revoked keeps read/stop available", async () => {
    const admin = await devLogin(app, email("m4a-gate-admin"));
    const createBody = { display_name: "M4A Gate" };

    const bootstrap = await app.inject({
      method: "GET",
      url: "/api/v1/workspace-entitlements/me",
      headers: { cookie: admin.cookie },
    });
    expect(bootstrap.statusCode).toBe(200);
    const bootstrapId = (bootstrap.json() as { id: string }).id;
    const bootstrapRevoked = await app.inject({
      method: "POST",
      url: `/api/v1/workspace-entitlements/${bootstrapId}/revoke`,
      headers: headers(admin),
      payload: { reason: "M4A gate reset" },
    });
    expect(bootstrapRevoked.statusCode).toBe(200);

    const deniedCreate = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: headers(admin),
      payload: createBody,
    });
    expect(deniedCreate.statusCode).toBe(403);
    expect((deniedCreate.json() as ErrorBody).error.reason).toBe("entitlement_required");
    expect((deniedCreate.json() as ErrorBody).error.details?.apply_endpoint).toBe("/api/v1/workspace-entitlements");

    const target = await grantWorkspaceEntitlement(harness.ctx, admin, { state: "pending" });
    const approver = await inviteRole(admin, "org_admin");
    const approved = await app.inject({
      method: "POST",
      url: `/api/v1/workspace-entitlements/${target.id}/approve`,
      headers: headers(approver),
      payload: {},
    });
    expect(approved.statusCode).toBe(200);

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: headers(admin),
      payload: createBody,
    });
    expect([200, 202]).toContain(created.statusCode);
    const workspaceId = (created.json() as { id: string }).id;
    await waitForWorkspaceState(admin, workspaceId, "ready");

    const revoked = await app.inject({
      method: "POST",
      url: `/api/v1/workspace-entitlements/${target.id}/revoke`,
      headers: headers(admin),
      payload: { reason: "M4A gate" },
    });
    expect(revoked.statusCode).toBe(200);

    const read = await app.inject({ method: "GET", url: `/api/v1/workspaces/${workspaceId}`, headers: { cookie: admin.cookie } });
    expect(read.statusCode).toBe(200);
    const stop = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${workspaceId}/stop`,
      headers: headers(admin),
    });
    expect(stop.statusCode).toBe(202);
    await waitForWorkspaceState(admin, workspaceId, "stopped");

    const deniedStart = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${workspaceId}/start`,
      headers: headers(admin),
    });
    expect(deniedStart.statusCode).toBe(403);
    expect((deniedStart.json() as ErrorBody).error.reason).toBe("entitlement_required");

    const deniedRecreate = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: headers(admin),
      payload: createBody,
    });
    expect(deniedRecreate.statusCode).toBe(403);
    expect((deniedRecreate.json() as ErrorBody).error.reason).toBe("entitlement_required");
  });

  test("M4A-ALWAYS-ON is org_admin only, checks quota and audits success", async () => {
    const admin = await devLogin(app, email("m4a-always-admin"));
    const builder = await inviteRole(admin, "builder");
    const target = await grantWorkspaceEntitlement(harness.ctx, builder, { state: "active" });
    const teamId = defaultTeamId(admin.orgId);

    const nonAdmin = await app.inject({
      method: "PATCH",
      url: `/api/v1/workspace-entitlements/${target.id}`,
      headers: headers(builder),
      payload: { always_on: true },
    });
    expect(nonAdmin.statusCode).toBe(403);

    harness.ctx.sqlite.query<{ id: string }, [string]>("DELETE FROM team_quotas WHERE org_id = ?").run(admin.orgId);
    const missingQuota = await app.inject({
      method: "PATCH",
      url: `/api/v1/workspace-entitlements/${target.id}`,
      headers: headers(admin),
      payload: { always_on: true },
    });
    expect(missingQuota.statusCode).toBe(409);
    expect((missingQuota.json() as ErrorBody).error.reason).toBe("ws_quota_exceeded");
    expect((missingQuota.json() as ErrorBody).error.details?.reason).toBe("team_quota_missing");

    setQuotas(admin.orgId, teamId, { teamWorkspaces: 0 });
    const exhausted = await app.inject({
      method: "PATCH",
      url: `/api/v1/workspace-entitlements/${target.id}`,
      headers: headers(admin),
      payload: { always_on: true },
    });
    expect(exhausted.statusCode).toBe(409);
    expect((exhausted.json() as ErrorBody).error.reason).toBe("ws_quota_exceeded");
    expect((exhausted.json() as ErrorBody).error.details?.reason).toBe("team_workspace_quota_exhausted");

    setQuotas(admin.orgId, teamId, { teamWorkspaces: 10, orgWorkspaces: 10 });
    const enabled = await app.inject({
      method: "PATCH",
      url: `/api/v1/workspace-entitlements/${target.id}`,
      headers: headers(admin),
      payload: { always_on: true },
    });
    expect(enabled.statusCode).toBe(200);
    expect((enabled.json() as { always_on: boolean }).always_on).toBe(true);
    expect(auditCount("workspace_entitlement.always_on.updated", target.id)).toBe(1);
  });
});