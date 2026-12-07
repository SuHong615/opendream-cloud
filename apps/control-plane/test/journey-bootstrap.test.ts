// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { devLogin, headers, setupHarness, type AuthSession, type TestHarness } from "./helpers/app";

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

interface EntitlementRow {
  id: string;
  org_id: string;
  user_id: string;
  team_id: string;
  state: "pending" | "active" | "revoked";
  decided_at: number | null;
  decided_by: string | null;
  revoked_at: number | null;
}

interface AuditRow {
  id: string;
  org_id: string;
  action: string;
  resource_id: string | null;
  detail: string | null;
}

interface ErrorBody {
  error: {
    code: string;
    reason?: string;
  };
}

function entitlementsFor(orgId: string, userId: string): EntitlementRow[] {
  return harness.ctx.sqlite
    .query<EntitlementRow, [string, string]>(
      `SELECT id, org_id, user_id, team_id, state, decided_at, decided_by, revoked_at
         FROM workspace_entitlements
        WHERE org_id = ? AND user_id = ?
        ORDER BY created_at DESC, id DESC`,
    )
    .all(orgId, userId);
}

function auditsFor(orgId: string, action: string): AuditRow[] {
  return harness.ctx.sqlite
    .query<AuditRow, [string, string]>(
      `SELECT id, org_id, action, resource_id, detail
         FROM audit_logs
        WHERE org_id = ? AND action = ?
        ORDER BY created_at DESC, id DESC`,
    )
    .all(orgId, action);
}

function defaultTeamId(orgId: string): string {
  const team = harness.ctx.sqlite
    .query<{ id: string }, [string]>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE LIMIT 1")
    .get(orgId);
  if (!team) throw new Error("default team not found");
  return team.id;
}

async function invite(admin: AuthSession, role: "builder" | "org_admin"): Promise<AuthSession> {
  const address = email(`journey-${role}`);
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/organizations/current/members",
    headers: headers(admin),
    payload: { email: address, role },
  });
  expect(response.statusCode).toBe(201);
  return devLogin(app, address);
}

async function applyForEntitlement(session: AuthSession, teamId?: string) {
  return app.inject({
    method: "POST",
    url: "/api/v1/workspace-entitlements",
    headers: headers(session),
    payload: teamId ? { team_id: teamId } : {},
  });
}

async function ensureWorkspace(session: AuthSession) {
  return app.inject({
    method: "POST",
    url: "/api/v1/workspaces/me/ensure",
    headers: headers(session),
    payload: {},
  });
}

describe("P0-BOOTSTRAP creator workspace entitlement journeys", () => {
  test("dev-login creates the personal-org creator entitlement and audit atomically", async () => {
    const admin = await devLogin(app, email("bootstrap-dev"));
    const rows = entitlementsFor(admin.orgId, admin.userId);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      org_id: admin.orgId,
      user_id: admin.userId,
      team_id: defaultTeamId(admin.orgId),
      state: "active",
      decided_by: admin.userId,
    });

    const audit = auditsFor(admin.orgId, "workspace_entitlement.bootstrap");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.resource_id).toBe(rows[0]!.id);
    expect(JSON.parse(audit[0]?.detail ?? "{}")).toMatchObject({
      team_id: rows[0]!.team_id,
      user_id: admin.userId,
      source: "dev_login",
    });

    const ensured = await ensureWorkspace(admin);
    expect([200, 202]).toContain(ensured.statusCode);
    const workspace = ensured.json() as { id: string; team_id: string | null };
    expect(typeof workspace.id).toBe("string");
    expect(workspace.team_id).toBeTruthy();
  });

  test("API-created org bootstraps its creator without changing the dev-login path", async () => {
    const admin = await devLogin(app, email("bootstrap-org-create"));
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/orgs",
      headers: headers(admin),
      payload: { name: "Bootstrap Created Org" },
    });
    expect(created.statusCode).toBe(201);

    const orgId = (created.json() as { id: string }).id;
    const rows = entitlementsFor(orgId, admin.userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      org_id: orgId,
      user_id: admin.userId,
      team_id: defaultTeamId(orgId),
      state: "active",
      decided_by: admin.userId,
    });

    const audit = auditsFor(orgId, "workspace_entitlement.bootstrap");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.resource_id).toBe(rows[0]!.id);
    expect(JSON.parse(audit[0]?.detail ?? "{}")).toMatchObject({
      team_id: rows[0]!.team_id,
      user_id: admin.userId,
      source: "org_create",
    });
  });

  test("enterprise invite flow keeps builder apply and org_admin approval, with no bootstrap row", async () => {
    const admin = await devLogin(app, email("journey-enterprise-admin"));
    const builder = await invite(admin, "builder");

    expect(builder.orgId).toBe(admin.orgId);
    expect(entitlementsFor(admin.orgId, builder.userId)).toHaveLength(0);
    expect(auditsFor(admin.orgId, "workspace_entitlement.bootstrap")).toHaveLength(1);

    const applied = await applyForEntitlement(builder, defaultTeamId(admin.orgId));
    expect(applied.statusCode).toBe(201);
    const pending = applied.json() as { id: string; state: string; user_id: string };
    expect(pending).toMatchObject({ state: "pending", user_id: builder.userId });

    const approved = await app.inject({
      method: "POST",
      url: `/api/v1/workspace-entitlements/${pending.id}/approve`,
      headers: headers(admin),
      payload: {},
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({
      id: pending.id,
      state: "active",
      decided_by: admin.userId,
    });

    const active = entitlementsFor(admin.orgId, builder.userId);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ id: pending.id, state: "active", decided_by: admin.userId });

    const ensured = await ensureWorkspace(builder);
    expect([200, 202]).toContain(ensured.statusCode);
    expect((ensured.json() as { team_id: string | null }).team_id).toBeTruthy();
  });

  test("single-admin org keeps the second member pending and forbids admin self-approval", async () => {
    const admin = await devLogin(app, email("journey-single-admin"));
    const builder = await invite(admin, "builder");

    const builderApply = await applyForEntitlement(builder);
    expect(builderApply.statusCode).toBe(201);
    const builderPending = builderApply.json() as { id: string; state: string };
    expect(builderPending.state).toBe("pending");

    const builderEnsure = await ensureWorkspace(builder);
    expect(builderEnsure.statusCode).toBe(403);
    expect((builderEnsure.json() as ErrorBody).error.reason).toBe("entitlement_required");

    const adminBootstrap = entitlementsFor(admin.orgId, admin.userId)[0];
    expect(adminBootstrap?.state).toBe("active");
    const revoked = await app.inject({
      method: "POST",
      url: `/api/v1/workspace-entitlements/${adminBootstrap!.id}/revoke`,
      headers: headers(admin),
      payload: { reason: "self-approval journey" },
    });
    expect(revoked.statusCode).toBe(200);

    const adminApply = await applyForEntitlement(admin);
    expect(adminApply.statusCode).toBe(201);
    const adminPending = adminApply.json() as { id: string; state: string };
    expect(adminPending.state).toBe("pending");

    const selfApprove = await app.inject({
      method: "POST",
      url: `/api/v1/workspace-entitlements/${adminPending.id}/approve`,
      headers: headers(admin),
      payload: {},
    });
    expect(selfApprove.statusCode).toBe(403);
    expect((selfApprove.json() as ErrorBody).error).toMatchObject({ code: "forbidden", reason: "authz_forbidden" });

    const stillPending = entitlementsFor(admin.orgId, admin.userId).find((row) => row.id === adminPending.id);
    expect(stillPending).toMatchObject({ state: "pending", decided_at: null, decided_by: null });
    expect(entitlementsFor(admin.orgId, builder.userId)[0]).toMatchObject({ state: "pending" });

    const denied = auditsFor(admin.orgId, "authz.denied").find((row) => row.resource_id === adminPending.id);
    expect(denied).toBeDefined();
    expect(JSON.parse(denied?.detail ?? "{}")).toMatchObject({ reason: "self_approval_forbidden" });
  });

  test("revocation blocks ensure with entitlement_required while workspace history remains readable", async () => {
    const admin = await devLogin(app, email("journey-revoke"));
    const bootstrap = entitlementsFor(admin.orgId, admin.userId)[0];
    expect(bootstrap?.state).toBe("active");

    const created = await ensureWorkspace(admin);
    expect([200, 202]).toContain(created.statusCode);
    const workspaceId = (created.json() as { id: string }).id;

    const revoked = await app.inject({
      method: "POST",
      url: `/api/v1/workspace-entitlements/${bootstrap!.id}/revoke`,
      headers: headers(admin),
      payload: { reason: "journey revocation" },
    });
    expect(revoked.statusCode).toBe(200);

    const denied = await ensureWorkspace(admin);
    expect(denied.statusCode).toBe(403);
    expect((denied.json() as ErrorBody).error).toMatchObject({
      code: "forbidden",
      reason: "entitlement_required",
    });

    const history = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${workspaceId}`,
      headers: { cookie: admin.cookie },
    });
    expect(history.statusCode).toBe(200);
    expect((history.json() as { id: string }).id).toBe(workspaceId);

    const rows = entitlementsFor(admin.orgId, admin.userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: bootstrap!.id,
      state: "revoked",
      revoked_at: expect.any(Number),
    });
    expect(auditsFor(admin.orgId, "workspace_entitlement.revoked")).toHaveLength(1);
  });
});