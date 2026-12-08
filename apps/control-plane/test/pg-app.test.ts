// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { buildApp } from "../src/app";
import { loadEnv } from "../src/env";
import { migratePostgres } from "../src/db/postgres-migrate";
import type { AppContext } from "../src/context";
import type { FastifyInstance } from "fastify";
import { devLogin, grantWorkspaceEntitlement, headers, type AuthSession } from "./helpers/app";
import { sweepIdleWorkspaces } from "../src/services/workspace-idle";

/**
 * End-to-end app test against real PostgreSQL as the unprivileged `opencode_app` role.
 * This is the proof that the AsyncLocalStorage request scope + SET LOCAL wiring actually
 * serves traffic under FORCE RLS (not just that the DDL exists).
 *
 * TEST_POSTGRES_URL is the superuser/migration URL; the app connects as opencode_app.
 */
const adminUrl = process.env.TEST_POSTGRES_URL;
let appUrl: string | undefined;
const APP_PASSWORD = "opencode-app-test-password";

if (!adminUrl) {
  console.warn("[pg-app] TEST_POSTGRES_URL is not set; skipping PostgreSQL end-to-end app test.");
}

let app: FastifyInstance;
let ctx: AppContext;
let dir: string;
let tenantA: AuthSession;
let tenantB: AuthSession;
let workspaceId = "";
let jitDomain = "";

function cookieFrom(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? [raw] : [];
  return list.map((item) => item.split(";")[0]!).join("; ");
}

async function mockOidcLogin(address: string): Promise<string> {
  const start = await app.inject({ method: "GET", url: "/api/v1/auth/login?redirect=/workspaces" });
  expect(start.statusCode).toBe(302);
  const state = new URL(String(start.headers.location), "http://localhost").searchParams.get("state")!;
  const authorize = await app.inject({ method: "GET", url: `/api/v1/auth/mock-authorize?state=${encodeURIComponent(state)}&email=${encodeURIComponent(address)}` });
  expect(authorize.statusCode).toBe(302);
  const callbackUrl = new URL(String(authorize.headers.location));
  const callback = await app.inject({ method: "GET", url: `${callbackUrl.pathname}${callbackUrl.search}` });
  expect(callback.statusCode).toBe(302);
  return cookieFrom(callback);
}

async function admin<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: adminUrl! });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

describe.skipIf(!adminUrl)("control-plane on PostgreSQL as opencode_app", () => {
  beforeAll(async () => {
    // Fresh CI databases may not have the role/table set yet; migrate first (idempotent).
    await migratePostgres(adminUrl!);
    // CI uses scram auth; give the test-only app role a password (created by migrations as LOGIN).
    await admin((client) => client.query(`ALTER ROLE opencode_app PASSWORD '${APP_PASSWORD}'`));
    const adminClientUrl = new URL(adminUrl!);
    adminClientUrl.username = "opencode_app";
    adminClientUrl.password = APP_PASSWORD;
    appUrl = adminClientUrl.toString();
    dir = mkdtempSync(join(tmpdir(), "oc-pg-app-"));
    const env = loadEnv({
      ...process.env,
      NODE_ENV: "test",
      DATABASE_URL: appUrl!,
      DATABASE_MIGRATION_URL: adminUrl!,
      ALLOW_DEV_LOGIN: "1",
      OIDC_ENABLED: "1",
      OIDC_MOCK: "1",
      SEED_DEV: "0",
      MOCK_PROVISION_MS: "5",
      DESTROY_COOLDOWN_MS: "40",
      // Keep the background timer out of this regression: the test advances idle time and
      // invokes the sweep directly so PostgreSQL RLS discovery is deterministic.
      WORKSPACE_IDLE_TIMEOUT_MS: "900000",
      WORKSPACE_IDLE_SWEEP_MS: "3600000",
      SESSION_SECRET: "test-session-secret-0123456789",
      APIKEY_PEPPER: "test-apikey-pepper-0123456789",
      TICKET_SECRET: "test-ticket-secret-0123456789",
      OPENCODE_CONFIG_OUT: join(dir, "opencode.json"),
    });
    const built = await buildApp({ env, quiet: process.env.OC_TEST_DEBUG !== "1" });
    app = built.app;
    ctx = built.ctx;
    await app.ready();
    tenantA = await devLogin(app, `pg-a-${crypto.randomUUID().slice(0, 8)}@example.com`);
    tenantB = await devLogin(app, `pg-b-${crypto.randomUUID().slice(0, 8)}@example.com`);
    jitDomain = `pg-${crypto.randomUUID().slice(0, 8)}.example`;
    await admin((client) =>
      client.query("INSERT INTO org_domains (id, org_id, domain, verified_at, created_at) VALUES ($1, $2, $3, $4, $4)", [
        crypto.randomUUID(),
        tenantA.orgId,
        jitDomain,
        Date.now(),
      ]),
    );
  }, 120_000);

  afterAll(async () => {
    if (app) await app.close();
    if (adminUrl && tenantA) {
      await admin((client) => client.query("DELETE FROM orgs WHERE id = ANY($1::text[])", [[tenantA.orgId, tenantB.orgId]]));
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("orgs and default teams are created for new tenants under RLS", async () => {
    expect(ctx.postgres).toBe(true);
    await admin(async (client) => {
      const teams = await client.query<{ org_id: string; slug: string; is_default: boolean }>(
        "SELECT org_id, slug, is_default FROM teams WHERE org_id = ANY($1::text[]) ORDER BY org_id",
        [[tenantA.orgId, tenantB.orgId]],
      );
      expect(teams.rows.length).toBe(2);
      for (const team of teams.rows) {
        expect(team.slug).toBe("default");
        expect(team.is_default).toBe(true);
      }
      const members = await client.query<{ c: number }>(
        "SELECT COUNT(*)::int AS c FROM team_members WHERE org_id = ANY($1::text[]) AND role = 'team_admin'",
        [[tenantA.orgId, tenantB.orgId]],
      );
      expect(members.rows[0]!.c).toBe(2);
    });
  });

  test("/me, api-keys and workspace creation run inside the tenant scope", async () => {
    const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: tenantA.cookie } });
    expect(me.statusCode).toBe(200);
    expect((me.json() as { active_org: { id: string } }).active_org.id).toBe(tenantA.orgId);

    const key = await app.inject({ method: "POST", url: "/api/v1/api-keys", headers: headers(tenantA), payload: { name: "pg key" } });
    expect(key.statusCode).toBe(201);

    await grantWorkspaceEntitlement(ctx, tenantA);
    const workspace = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: headers(tenantA),
      payload: { display_name: "PG workspace" },
    });
    expect([200, 202]).toContain(workspace.statusCode);
    workspaceId = (workspace.json() as { id: string }).id;

    const org = await app.inject({ method: "GET", url: "/api/v1/organizations/current", headers: { cookie: tenantA.cookie } });
    expect(org.statusCode).toBe(200);
    expect((org.json() as { organization: { id: string } }).organization.id).toBe(tenantA.orgId);

    const quotas = await app.inject({ method: "GET", url: "/api/v1/organizations/current/quotas", headers: { cookie: tenantA.cookie } });
    expect(quotas.statusCode).toBe(200);
    expect((quotas.json() as { workspaces: number }).workspaces).toBe(10);
  });

  test("tenant B cannot read or mutate tenant A's workspace/key under RLS", async () => {
    const get = await app.inject({ method: "GET", url: `/api/v1/workspaces/${workspaceId}`, headers: { cookie: tenantB.cookie } });
    expect(get.statusCode).toBe(404);
    const keys = await app.inject({ method: "GET", url: "/api/v1/api-keys", headers: { cookie: tenantB.cookie } });
    expect(keys.statusCode).toBe(200);
    const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: tenantB.cookie } });
    expect((me.json() as { active_org: { id: string } }).active_org.id).toBe(tenantB.orgId);
  });

  test("idle sweeper discovers and stops a ready workspace under FORCE RLS", async () => {
    type WorkspaceIdleRow = { state: string; pvc_name: string | null; deleted_at: number | null };
    let row: WorkspaceIdleRow | undefined;
    for (let i = 0; i < 200; i += 1) {
      row = await admin(async (client) => {
        const result = await client.query<WorkspaceIdleRow>(
          "SELECT state, pvc_name, deleted_at FROM workspaces WHERE id = $1 AND org_id = $2",
          [workspaceId, tenantA.orgId],
        );
        return result.rows[0];
      });
      if (row?.state === "ready") break;
      await Bun.sleep(25);
    }
    expect(row?.state).toBe("ready");

    // Avoid racing the wall clock or background interval: place the row beyond the configured
    // idle cutoff, then invoke the same sweep body directly.
    const idleAt = Date.now() - ctx.env.WORKSPACE_IDLE_TIMEOUT_MS - 1_000;
    await admin((client) =>
      client.query(
        "UPDATE workspaces SET idle_since = $1, last_activity_at = $1 WHERE id = $2 AND org_id = $3",
        [idleAt, workspaceId, tenantA.orgId],
      ),
    );
    expect(await sweepIdleWorkspaces(ctx, Date.now())).toBeGreaterThanOrEqual(1);

    for (let i = 0; i < 100; i += 1) {
      row = await admin(async (client) => {
        const result = await client.query<WorkspaceIdleRow>(
          "SELECT state, pvc_name, deleted_at FROM workspaces WHERE id = $1 AND org_id = $2",
          [workspaceId, tenantA.orgId],
        );
        return result.rows[0];
      });
      if (row?.state === "stopped") break;
      await Bun.sleep(20);
    }
    expect(row?.state).toBe("stopped");
    expect(row?.pvc_name).toBe(`ws-${workspaceId}`);
    expect(row?.deleted_at).toBeNull();

    const events = await admin(async (client) => {
      const result = await client.query<{ type: string }>(
        "SELECT type FROM workspace_events WHERE org_id = $1 AND workspace_id = $2 ORDER BY seq",
        [tenantA.orgId, workspaceId],
      );
      return result.rows.map((event) => event.type);
    });
    expect(events).toContain("stopped");

    const audits = await admin(async (client) => {
      const result = await client.query<{ c: number }>(
        "SELECT COUNT(*)::int AS c FROM audit_logs WHERE org_id = $1 AND action = 'workspace.stopped' AND resource_id = $2",
        [tenantA.orgId, workspaceId],
      );
      return result.rows[0]?.c ?? 0;
    });
    expect(audits).toBeGreaterThanOrEqual(1);
  }, 30_000);

  test("audit rows written by the request are visible to the owning tenant only", async () => {
    // audit is best-effort/async; give it a moment without polling the app.
    await Bun.sleep(100);
    const audit = await app.inject({ method: "GET", url: "/api/v1/audit-logs", headers: { cookie: tenantA.cookie } });
    expect(audit.statusCode).toBe(200);
    const items = (audit.json() as { items: Array<{ action: string; org_id: string }> }).items;
    expect(items.some((item) => item.action === "apikey.create")).toBe(true);
    expect(items.every((item) => item.org_id === tenantA.orgId)).toBe(true);
  });

  test("P0-M4b2a application traffic is isolated by tenant and team under FORCE RLS", async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const createTeam = async (name: string): Promise<string> => {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/teams",
        headers: headers(tenantA),
        payload: { name: `${name}-${suffix}` },
      });
      expect(response.statusCode).toBe(201);
      return (response.json() as { id: string }).id;
    };
    const allowedTeamId = await createTeam("m4b2a-allowed");
    const deniedTeamId = await createTeam("m4b2a-denied");
    const builderEmail = `pg-m4b2a-builder-${suffix}@example.com`;
    const invited = await app.inject({
      method: "POST",
      url: "/api/v1/organizations/current/members",
      headers: headers(tenantA),
      payload: { email: builderEmail, role: "builder" },
    });
    expect(invited.statusCode).toBe(201);
    const added = await app.inject({
      method: "POST",
      url: `/api/v1/teams/${allowedTeamId}/members`,
      headers: headers(tenantA),
      payload: { email: builderEmail, role: "member" },
    });
    expect(added.statusCode).toBe(201);
    const builder = await devLogin(app, builderEmail);

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/apps",
      headers: headers(tenantA),
      payload: {
        team_id: deniedTeamId,
        name: `PG isolation ${suffix}`,
        visibility: "team",
      },
    });
    expect(created.statusCode).toBe(201);
    const appId = (created.json() as { id: string }).id;

    const crossTeam = await app.inject({
      method: "GET",
      url: `/api/v1/apps/${appId}`,
      headers: { cookie: builder.cookie },
    });
    expect(crossTeam.statusCode).toBe(403);
    expect((crossTeam.json() as { error: { code: string } }).error.code).toBe("forbidden");

    const crossTenant = await app.inject({
      method: "GET",
      url: `/api/v1/apps/${appId}`,
      headers: { cookie: tenantB.cookie },
    });
    expect(crossTenant.statusCode).toBe(404);

    const rows = await admin(async (client) => {
      const owned = await client.query<{ org_id: string; team_id: string }>(
        "SELECT org_id, team_id FROM applications WHERE org_id = $1 AND id = $2",
        [tenantA.orgId, appId],
      );
      const foreign = await client.query<{ id: string }>(
        "SELECT id FROM applications WHERE org_id = $1 AND id = $2",
        [tenantB.orgId, appId],
      );
      return { owned: owned.rows, foreign: foreign.rows };
    });
    expect(rows.owned).toEqual([{ org_id: tenantA.orgId, team_id: deniedTeamId }]);
    expect(rows.foreign).toEqual([]);

    const scoped = new Client({ connectionString: appUrl! });
    await scoped.connect();
    try {
      await scoped.query("BEGIN");
      await scoped.query("SELECT set_config('app.org_id', $1, true)", [tenantB.orgId]);
      const hidden = await scoped.query<{ id: string }>(
        "SELECT id FROM applications WHERE org_id = $1 AND id = $2",
        [tenantA.orgId, appId],
      );
      expect(hidden.rowCount).toBe(0);
      await scoped.query("COMMIT");

      await scoped.query("BEGIN");
      await scoped.query("SELECT set_config('app.org_id', $1, true)", [tenantA.orgId]);
      const visible = await scoped.query<{ id: string }>(
        "SELECT id FROM applications WHERE org_id = $1 AND id = $2",
        [tenantA.orgId, appId],
      );
      expect(visible.rows).toEqual([{ id: appId }]);
      await scoped.query("COMMIT");
    } finally {
      await scoped.end();
    }

    await Bun.sleep(150);
    const audits = await admin(async (client) => {
      const result = await client.query<{ c: number }>(
        "SELECT COUNT(*)::int AS c FROM audit_logs WHERE org_id = $1 AND action = 'authz.denied' AND outcome = 'denied' AND resource_id = $2",
        [tenantA.orgId, appId],
      );
      return result.rows[0]?.c ?? 0;
    });
    expect(audits).toBeGreaterThanOrEqual(1);
  });
  test("OIDC domain mapping + JIT runs under RLS and identity-level users policy", async () => {
    const address = `pg-jit-${crypto.randomUUID().slice(0, 6)}@${jitDomain}`;
    const cookie = await mockOidcLogin(address);
    const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie } });
    expect(me.statusCode).toBe(200);
    const body = me.json() as { active_org: { id: string; role: string }; user: { email: string } };
    expect(body.user.email).toBe(address);
    expect(body.active_org.id).toBe(tenantA.orgId);
    expect(body.active_org.role).toBe("viewer");

    const cross = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: tenantB.cookie } });
    expect((cross.json() as { user: { email: string } }).user.email).not.toBe(address);
  });

  test("SCIM token auth + deactivation transaction runs under RLS", async () => {
    const created = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${tenantA.orgId}/scim-tokens`,
      headers: headers(tenantA),
      payload: { label: "pg-scim" },
    });
    expect(created.statusCode).toBe(201);
    const token = (created.json() as { plaintext: string }).plaintext;
    const list = await app.inject({ method: "GET", url: "/scim/v2/Users", headers: { authorization: `Bearer ${token}` } });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { totalResults: number }).totalResults).toBeGreaterThan(0);

    const userName = `pg-scim-user-${crypto.randomUUID().slice(0, 6)}@example.com`;
    const user = await app.inject({
      method: "POST",
      url: "/scim/v2/Users",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: { userName, displayName: "PG SCIM", roles: [{ value: "builder" }] },
    });
    expect(user.statusCode).toBe(201);
    const userId = (user.json() as { id: string }).id;
    const session = await devLogin(app, userName);
    const deactivated = await app.inject({
      method: "PATCH",
      url: `/scim/v2/Users/${userId}`,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: { Operations: [{ op: "replace", path: "active", value: false }] },
    });
    expect(deactivated.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: session.cookie } })).statusCode).toBe(401);
  });
});
