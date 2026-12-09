// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import { migratePostgres } from "../src/db/postgres-migrate";

const url = process.env.TEST_POSTGRES_URL;

if (!url) {
  console.warn("[m6-pg] TEST_POSTGRES_URL is not set; skipping P0-M6 PostgreSQL RLS tests.");
}

const orgA = crypto.randomUUID();
const orgB = crypto.randomUUID();
const userA = crypto.randomUUID();
const userB = crypto.randomUUID();
const teamA = crypto.randomUUID();
const teamB = crypto.randomUUID();
const sessionA = crypto.randomUUID();
const sessionB = crypto.randomUUID();
const deviceA = crypto.randomUUID();
const deviceB = crypto.randomUUID();
const deviceSessionA = crypto.randomUUID();
const deviceSessionB = crypto.randomUUID();
const notificationA = crypto.randomUUID();
const notificationB = crypto.randomUUID();
const approvalA = crypto.randomUUID();
const approvalB = crypto.randomUUID();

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

async function expectPgError(query: Promise<unknown>, code: string): Promise<void> {
  try {
    await query;
    throw new Error(`expected PostgreSQL error ${code}`);
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code);
  }
}

async function withTenantTx(
  client: Client,
  orgId: string,
  userId: string,
  fn: () => Promise<void>,
): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)", [orgId, userId]);
    await fn();
  } finally {
    await client.query("ROLLBACK");
  }
}

async function seed(): Promise<void> {
  await withClient(async (client) => {
    const now = Date.now();
    await client.query(
      "INSERT INTO users (id, email, display_name, created_at) VALUES ($1, $2, 'Device A', $3), ($4, $5, 'Device B', $3)",
      [userA, `m6-a-${userA}@example.com`, now, userB, `m6-b-${userB}@example.com`],
    );
    await client.query(
      "INSERT INTO orgs (id, slug, name, kind, created_at) VALUES ($1, $2, 'M6 Tenant A', 'team', $3), ($4, $5, 'M6 Tenant B', 'team', $3)",
      [orgA, `m6-a-${orgA.slice(0, 8)}`, now, orgB, `m6-b-${orgB.slice(0, 8)}`],
    );
    await client.query(
      "INSERT INTO teams (id, org_id, slug, name, is_default, created_at, updated_at) VALUES ($1, $2, 'default', 'Default', TRUE, $3, $3), ($4, $5, 'default', 'Default', TRUE, $3, $3)",
      [teamA, orgA, now, teamB, orgB],
    );
    await client.query(
      `INSERT INTO sessions (id, org_id, user_id, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5), ($6, $7, $8, $4, $5)`,
      [sessionA, orgA, userA, now, now + 3_600_000, sessionB, orgB, userB],
    );
    await client.query(
      `INSERT INTO devices (id, org_id, user_id, platform, name, state, last_seen_at, created_at)
       VALUES ($1, $2, $3, 'desktop', 'Tenant A laptop', 'active', $4, $4),
              ($5, $6, $7, 'mobile', 'Tenant B phone', 'active', $4, $4)`,
      [deviceA, orgA, userA, now, deviceB, orgB, userB],
    );
    await client.query(
      `INSERT INTO device_sessions (id, org_id, device_id, session_id, created_at)
       VALUES ($1, $2, $3, $4, $5), ($6, $7, $8, $9, $5)`,
      [deviceSessionA, orgA, deviceA, sessionA, now, deviceSessionB, orgB, deviceB, sessionB],
    );
    await client.query(
      `INSERT INTO notifications (id, org_id, user_id, kind, title, body, ref, created_at)
       VALUES ($1, $2, $3, 'approval', 'Tenant A notice', 'a', '{"approval_id":"a"}'::jsonb, $4),
              ($5, $6, $7, 'task', 'Tenant B notice', 'b', '{"run_id":"b"}'::jsonb, $4)`,
      [notificationA, orgA, userA, now, notificationB, orgB, userB],
    );
    await client.query(
      `INSERT INTO approvals (id, org_id, team_id, subject_type, subject_id, action, status, requested_by, metadata, created_at, expires_at)
       VALUES ($1, $2, $3, 'mcp_tool', 'tool-a', 'invoke', 'pending', $4, '{"tool_name":"doc.write"}'::jsonb, $5, $6),
              ($7, $8, $9, 'mcp_tool', 'tool-b', 'invoke', 'pending', $10, '{"tool_name":"doc.write"}'::jsonb, $5, $6)`,
      [approvalA, orgA, teamA, userA, now, now + 60_000, approvalB, orgB, teamB, userB],
    );
  });
}

describe.skipIf(!url)("P0-M6 PostgreSQL RLS dual-tenant", () => {
  beforeAll(async () => {
    await migratePostgres(url!);
    await seed();
  }, 120_000);

  test("no tenant context sees zero M6 rows and each tenant cannot read the other's rows", async () => {
    await withAppRole(async (client) => {
      for (const table of ["devices", "device_sessions", "notifications"]) {
        const none = await client.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM ${table}`);
        expect(none.rows[0]!.c).toBe(0);
      }

      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)", [orgA, userA]);
        for (const table of ["devices", "device_sessions", "notifications"]) {
          const own = await client.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM ${table}`);
          expect(own.rows[0]!.c).toBe(1);
        }
        expect((await client.query("SELECT COUNT(*)::int AS c FROM devices WHERE id = $1", [deviceB])).rows[0]!.c).toBe(0);
        expect((await client.query("SELECT COUNT(*)::int AS c FROM notifications WHERE id = $1", [notificationB])).rows[0]!.c).toBe(0);
        expect((await client.query("SELECT COUNT(*)::int AS c FROM approvals WHERE id = $1", [approvalB])).rows[0]!.c).toBe(0);
      } finally {
        await client.query("ROLLBACK");
      }

      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)", [orgB, userB]);
        expect((await client.query("SELECT COUNT(*)::int AS c FROM devices WHERE org_id = $1", [orgA])).rows[0]!.c).toBe(0);
        expect((await client.query("SELECT COUNT(*)::int AS c FROM notifications WHERE org_id = $1", [orgA])).rows[0]!.c).toBe(0);
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });

  test("RLS WITH CHECK rejects cross-tenant device writes and the composite FK rejects cross-tenant session binding", async () => {
    await withAppRole(async (client) => {
      await withTenantTx(client, orgA, userA, async () => {
        await expectPgError(
          client.query(
            `INSERT INTO devices (id, org_id, user_id, platform, name, state, created_at)
             VALUES ($1, $2, $3, 'desktop', 'smuggled', 'active', $4)`,
            [crypto.randomUUID(), orgB, userB, Date.now()],
          ),
          "42501",
        );
      });
      await withTenantTx(client, orgA, userA, async () => {
        await expectPgError(
          client.query(
            `INSERT INTO device_sessions (id, org_id, device_id, session_id, created_at)
             VALUES ($1, $2, $3, $4, $5)`,
            [crypto.randomUUID(), orgA, deviceA, sessionB, Date.now()],
          ),
          "23503",
        );
      });
      await withTenantTx(client, orgA, userA, async () => {
        await expectPgError(
          client.query(
            `INSERT INTO notifications (id, org_id, user_id, kind, title, created_at)
             VALUES ($1, $2, $3, 'system', 'smuggled', $4)`,
            [crypto.randomUUID(), orgB, userB, Date.now()],
          ),
          "42501",
        );
      });
    });
  });

  test("revoking a device also revokes its bound session inside the tenant", async () => {
    await withAppRole(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)", [orgA, userA]);
        const now = Date.now();
        await client.query("UPDATE devices SET state = 'revoked', revoked_at = $1 WHERE id = $2", [now, deviceA]);
        const bound = await client.query<{ session_id: string }>(
          "SELECT session_id FROM device_sessions WHERE device_id = $1 AND revoked_at IS NULL",
          [deviceA],
        );
        expect(bound.rows.map((row) => row.session_id)).toEqual([sessionA]);
        await client.query("UPDATE device_sessions SET revoked_at = $1 WHERE device_id = $2 AND revoked_at IS NULL", [now, deviceA]);
        const revoked = await client.query(
          "UPDATE sessions SET revoked_at = $1 WHERE org_id = $2 AND revoked_at IS NULL AND id = ANY($3::text[])",
          [now, orgA, [sessionA]],
        );
        expect(revoked.rowCount).toBe(1);
        // Tenant B's session is outside this tenant scope and is not even visible here.
        const other = await client.query<{ c: number }>("SELECT COUNT(*)::int AS c FROM sessions WHERE id = $1", [sessionB]);
        expect(other.rows[0]!.c).toBe(0);
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });

  test("role_permissions contains the P0-M6 device/notification keys", async () => {
    await withClient(async (client) => {
      const rows = await client.query<{ key: string; permission: string }>(
        `SELECT r.key, rp.permission
           FROM roles r
           JOIN role_permissions rp ON rp.role_id = r.id
          WHERE r.org_id IS NULL
            AND r.key = ANY($1::text[])
            AND rp.permission = ANY($2::text[])
          ORDER BY r.key, rp.permission`,
        [
          ["org_admin", "team_admin", "builder", "operator", "viewer", "auditor"],
          ["device.register", "device.manage", "notify.read"],
        ],
      );
      const pairs = rows.rows.map((row) => `${row.key}:${row.permission}`);
      expect(pairs).toContain("builder:device.register");
      expect(pairs).toContain("builder:notify.read");
      expect(pairs).toContain("viewer:device.register");
      expect(pairs).toContain("auditor:notify.read");
      expect(pairs).toContain("org_admin:device.manage");
      expect(pairs.some((pair) => pair.startsWith("operator:"))).toBe(false);
    });
  });
});

afterAll(async () => {
  if (!url) return;
  await withClient(async (client) => {
    // Org cascades remove devices, device_sessions, notifications, approvals, sessions and teams.
    await client.query("DELETE FROM orgs WHERE id = ANY($1::text[])", [[orgA, orgB]]);
    await client.query("DELETE FROM users WHERE id = ANY($1::text[])", [[userA, userB]]);
  });
});
