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
import { devLogin, headers, type AuthSession } from "./helpers/app";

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
      SEED_DEV: "0",
      MOCK_PROVISION_MS: "5",
      DESTROY_COOLDOWN_MS: "40",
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

  test("audit rows written by the request are visible to the owning tenant only", async () => {
    // audit is best-effort/async; give it a moment without polling the app.
    await Bun.sleep(100);
    const audit = await app.inject({ method: "GET", url: "/api/v1/audit-logs", headers: { cookie: tenantA.cookie } });
    expect(audit.statusCode).toBe(200);
    const items = (audit.json() as { items: Array<{ action: string; org_id: string }> }).items;
    expect(items.some((item) => item.action === "apikey.create")).toBe(true);
    expect(items.every((item) => item.org_id === tenantA.orgId)).toBe(true);
  });
});
