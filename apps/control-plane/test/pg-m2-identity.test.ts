// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import { migratePostgres } from "../src/db/postgres-migrate";

/**
 * P0-M2 PostgreSQL proof: identity tables are FORCE-RLS tenant scoped, `users` is identity-level
 * RLS (self + same-org), the SECURITY DEFINER login helpers work without a tenant scope, the SCIM
 * token hash bootstrap exposes exactly one row, and the outbox is only readable by the platform
 * connection.
 */
const url = process.env.TEST_POSTGRES_URL;

if (!url) {
  console.warn("[pg-m2] TEST_POSTGRES_URL is not set; skipping PostgreSQL identity RLS tests.");
}

const orgA = crypto.randomUUID();
const orgB = crypto.randomUUID();
const userA = crypto.randomUUID();
const userB = crypto.randomUUID();
const userC = crypto.randomUUID();
const teamA = crypto.randomUUID();
const scimHash = `hash-${crypto.randomUUID()}`;
const domainA = `a-${crypto.randomUUID().slice(0, 8)}.example`;
const domainB = `b-${crypto.randomUUID().slice(0, 8)}.example`;
const unverifiedDomain = `u-${crypto.randomUUID().slice(0, 8)}.example`;

async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url! });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function withAppRole<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  return withClient(async (client) => {
    await client.query("SET ROLE opencode_app");
    try {
      return await fn(client);
    } finally {
      await client.query("RESET ROLE").catch(() => undefined);
    }
  });
}

async function withTenant<T>(orgId: string, userId: string | null, fn: (client: Client) => Promise<T>): Promise<T> {
  return withAppRole(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)", [orgId, userId ?? ""]);
      return await fn(client);
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

async function seed(): Promise<void> {
  const now = Date.now();
  await withClient(async (client) => {
    await client.query("INSERT INTO users (id, email, display_name, created_at) VALUES ($1, $2, 'A', $3)", [userA, `a-${userA}@example.com`, now]);
    await client.query("INSERT INTO users (id, email, display_name, created_at) VALUES ($1, $2, 'B', $3)", [userB, `b-${userB}@example.com`, now]);
    await client.query("INSERT INTO users (id, email, display_name, created_at) VALUES ($1, $2, 'C', $3)", [userC, `c-${userC}@example.com`, now]);
    await client.query("INSERT INTO orgs (id, slug, name, kind, created_at) VALUES ($1, $2, 'A', 'team', $3)", [orgA, `org-${orgA.slice(0, 8)}`, now]);
    await client.query("INSERT INTO orgs (id, slug, name, kind, created_at) VALUES ($1, $2, 'B', 'team', $3)", [orgB, `org-${orgB.slice(0, 8)}`, now]);
    await client.query("INSERT INTO memberships (id, org_id, user_id, role, status, created_at) VALUES ($1, $2, $3, 'org_admin', 'active', $4)", [crypto.randomUUID(), orgA, userA, now]);
    await client.query("INSERT INTO memberships (id, org_id, user_id, role, status, created_at) VALUES ($1, $2, $3, 'builder', 'active', $4)", [crypto.randomUUID(), orgA, userC, now]);
    await client.query("INSERT INTO memberships (id, org_id, user_id, role, status, created_at) VALUES ($1, $2, $3, 'org_admin', 'active', $4)", [crypto.randomUUID(), orgB, userB, now]);
    await client.query("INSERT INTO teams (id, org_id, slug, name, is_default, created_at, updated_at) VALUES ($1, $2, 'default', 'Default', TRUE, $3, $3)", [teamA, orgA, now]);
    await client.query("INSERT INTO org_domains (id, org_id, domain, verified_at, verification_token, created_at) VALUES ($1, $2, $3, $4, NULL, $4)", [crypto.randomUUID(), orgA, domainA, now]);
    await client.query("INSERT INTO org_domains (id, org_id, domain, verified_at, verification_token, created_at) VALUES ($1, $2, $3, $4, NULL, $4)", [crypto.randomUUID(), orgB, domainB, now]);
    await client.query("INSERT INTO org_domains (id, org_id, domain, verified_at, verification_token, created_at) VALUES ($1, $2, $3, NULL, 'tok', $4)", [crypto.randomUUID(), orgA, unverifiedDomain, now]);
    await client.query(
      "INSERT INTO org_idp_configs (org_id, issuer, client_id, scopes, group_claim, jit_enabled, scim_only, created_at, updated_at) VALUES ($1, 'https://idp.example', 'client-a', 'openid email', 'groups', TRUE, FALSE, $2, $2)",
      [orgA, now],
    );
    await client.query("INSERT INTO group_role_map (id, org_id, idp_group, team_id, role, created_at) VALUES ($1, $2, 'eng', $3, 'builder', $4)", [crypto.randomUUID(), orgA, teamA, now]);
    await client.query("INSERT INTO scim_tokens (id, org_id, token_hash, label, created_at) VALUES ($1, $2, $3, 'test', $4)", [crypto.randomUUID(), orgA, scimHash, now]);
    await client.query(
      "INSERT INTO resource_acls (id, org_id, resource_type, resource_id, subject_type, subject_id, actions, created_at) VALUES ($1, $2, 'workspace', 'w1', 'user', $3, '[\"read\"]'::jsonb, $4)",
      [crypto.randomUUID(), orgA, userC, now],
    );
    await client.query("INSERT INTO outbox_events (id, org_id, topic, payload, status, attempts, available_at, created_at) VALUES ($1, $2, 't', '{}', 'pending', 0, $3, $3)", [crypto.randomUUID(), orgA, now]);
    await client.query("INSERT INTO outbox_events (id, org_id, topic, payload, status, attempts, available_at, created_at) VALUES ($1, $2, 't', '{}', 'pending', 0, $3, $3)", [crypto.randomUUID(), orgB, now]);
  });
}

describe.skipIf(!url)("P0-M2 PostgreSQL identity RLS / helpers", () => {
  beforeAll(async () => {
    await migratePostgres(url!);
    await seed();
  }, 120_000);

  afterAll(async () => {
    if (!url) return;
    await withClient((client) => client.query("DELETE FROM orgs WHERE id = ANY($1::text[])", [[orgA, orgB]]));
  });

  test("new identity tables are tenant-RLS isolated", async () => {
    await withAppRole(async (client) => {
      for (const table of ["org_domains", "org_idp_configs", "group_role_map", "scim_tokens", "resource_acls"]) {
        const none = await client.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM ${table}`);
        expect(none.rows[0]!.c).toBe(0);
      }
    });
    await withTenant(orgA, userA, async (client) => {
      const domains = await client.query<{ org_id: string }>("SELECT org_id FROM org_domains");
      expect(domains.rows.every((row) => row.org_id === orgA)).toBe(true);
      expect(domains.rows.length).toBe(2);
      const scim = await client.query<{ org_id: string }>("SELECT org_id FROM scim_tokens");
      expect(scim.rows.map((row) => row.org_id)).toEqual([orgA]);
    });
  });

  test("users identity RLS exposes only self / same-org members", async () => {
    await withAppRole(async (client) => {
      const none = await client.query<{ c: number }>("SELECT COUNT(*)::int AS c FROM users");
      expect(none.rows[0]!.c).toBe(0);
    });
    await withTenant(orgA, userA, async (client) => {
      const users = await client.query<{ id: string }>("SELECT id FROM users ORDER BY id");
      const ids = users.rows.map((row) => row.id);
      expect(ids).toContain(userA);
      expect(ids).toContain(userC);
      expect(ids).not.toContain(userB);
    });
    await withTenant(orgA, null, async (client) => {
      // Same-org read (e.g. member list) does not require the caller's own id.
      const ids = (await client.query<{ id: string }>("SELECT id FROM users")).rows.map((row) => row.id);
      expect(ids).toEqual(expect.arrayContaining([userA, userC]));
      expect(ids).not.toContain(userB);
    });
  });

  test("SECURITY DEFINER login helpers work before a tenant scope exists", async () => {
    await withAppRole(async (client) => {
      const user = await client.query<{ id: string; email: string }>("SELECT id, email FROM app_find_user_by_email($1)", [`A-${userA}@EXAMPLE.COM`]);
      expect(user.rows.length).toBe(1);
      expect(user.rows[0]!.id).toBe(userA);

      const verified = await client.query<{ org_id: string }>("SELECT org_id FROM app_resolve_org_by_domain($1)", [domainA.toUpperCase()]);
      expect(verified.rows.map((row) => row.org_id)).toEqual([orgA]);
      const unverified = await client.query<{ org_id: string }>("SELECT org_id FROM app_resolve_org_by_domain($1)", [unverifiedDomain]);
      expect(unverified.rows.length).toBe(0);

      const newUser = crypto.randomUUID();
      const ensured = await client.query<{ app_ensure_user: string }>("SELECT app_ensure_user($1, $2, 'Invited', $3)", [
        newUser,
        `invited-${newUser}@example.com`,
        Date.now(),
      ]);
      expect(ensured.rows[0]!.app_ensure_user).toBe(newUser);
      const again = await client.query<{ app_ensure_user: string }>("SELECT app_ensure_user($1, $2, 'Invited', $3)", [
        crypto.randomUUID(),
        `invited-${newUser}@example.com`,
        Date.now(),
      ]);
      expect(again.rows[0]!.app_ensure_user).toBe(newUser);
    });
  });

  test("SCIM token hash bootstrap exposes exactly the matching row", async () => {
    await withAppRole(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.scim_token_hash', $1, true)", [scimHash]);
        const row = await client.query<{ org_id: string }>("SELECT org_id FROM scim_tokens");
        expect(row.rows.map((item) => item.org_id)).toEqual([orgA]);
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });

  test("outbox is tenant-scoped for the app and fully visible to the platform connection", async () => {
    await withTenant(orgA, userA, async (client) => {
      const rows = await client.query<{ org_id: string }>("SELECT org_id FROM outbox_events");
      expect(rows.rows.every((row) => row.org_id === orgA)).toBe(true);
    });
    await withClient(async (client) => {
      const rows = await client.query<{ c: number }>("SELECT COUNT(*)::int AS c FROM outbox_events WHERE org_id = ANY($1::text[])", [[orgA, orgB]]);
      expect(rows.rows[0]!.c).toBe(2);
    });
  });
});
