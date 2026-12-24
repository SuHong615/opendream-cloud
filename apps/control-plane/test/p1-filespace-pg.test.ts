// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import { migratePostgres } from "../src/db/postgres-migrate";

const url = process.env.TEST_POSTGRES_URL;

if (!url) {
  console.warn("[p1-filespace-pg] TEST_POSTGRES_URL is not set; skipping FileSpace/CloudFile PostgreSQL RLS tests.");
}

const tenantA = crypto.randomUUID();
const tenantB = crypto.randomUUID();
const userA = crypto.randomUUID();
const userB = crypto.randomUUID();
const teamA = crypto.randomUUID();
const teamB = crypto.randomUUID();
const spaceA = crypto.randomUUID();
const spaceB = crypto.randomUUID();
const fileA = crypto.randomUUID();
const fileB = crypto.randomUUID();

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

async function seedFileSpaces(): Promise<void> {
  await withClient(async (client) => {
    const now = Date.now();
    await client.query(
      "INSERT INTO users (id, email, display_name, created_at) VALUES ($1, $2, 'Tenant A', $3), ($4, $5, 'Tenant B', $3)",
      [userA, `fs-a-${userA}@example.com`, now, userB, `fs-b-${userB}@example.com`],
    );
    await client.query(
      "INSERT INTO orgs (id, slug, name, kind, created_at) VALUES ($1, $2, 'FS Tenant A', 'team', $3), ($4, $5, 'FS Tenant B', 'team', $3)",
      [tenantA, `fs-a-${tenantA.slice(0, 8)}`, now, tenantB, `fs-b-${tenantB.slice(0, 8)}`],
    );
    await client.query(
      "INSERT INTO teams (id, org_id, slug, name, is_default, created_at, updated_at) VALUES ($1, $2, 'default', 'Default', TRUE, $3, $3), ($4, $5, 'default', 'Default', TRUE, $3, $3)",
      [teamA, tenantA, now, teamB, tenantB],
    );
    await client.query(
      `INSERT INTO filespaces (id, org_id, team_id, owner_user_id, name, description, retention_days, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'docs-a', 'tenant a docs', 30, $5, $5),
              ($6, $7, $8, $9, 'docs-b', 'tenant b docs', 30, $5, $5)`,
      [spaceA, tenantA, teamA, userA, now, spaceB, tenantB, teamB, userB],
    );
    await client.query(
      `INSERT INTO cloud_files (id, org_id, filespace_id, path, name, is_dir, content_type, size, sha256, storage_key, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, 'a.txt', 'a.txt', false, 'text/plain', 1, $4, $5, $6, $7, $7),
              ($8, $9, $10, 'b.txt', 'b.txt', false, 'text/plain', 1, $4, $11, $12, $7, $7)`,
      [fileA, tenantA, spaceA, "a".repeat(64), `s3://fs-a/${spaceA}/a.txt`, userA, now, fileB, tenantB, spaceB, `s3://fs-b/${spaceB}/b.txt`, userB],
    );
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

describe.skipIf(!url)("P1 FileSpace/CloudFile PostgreSQL RLS and composite FKs", () => {
  beforeAll(async () => {
    await migratePostgres(url!);
    await seedFileSpaces();
  }, 120_000);

  test("no tenant context sees zero filespace rows; each tenant is isolated", async () => {
    await withAppRole(async (client) => {
      for (const table of ["filespaces", "cloud_files"]) {
        const none = await client.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM ${table}`);
        expect(none.rows[0]!.c).toBe(0);
      }

      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)", [tenantA, userA]);
        for (const table of ["filespaces", "cloud_files"]) {
          const own = await client.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM ${table}`);
          expect(own.rows[0]!.c).toBe(1);
        }
        const bVisibleFromA = await client.query<{ c: number }>("SELECT COUNT(*)::int AS c FROM filespaces WHERE id = $1", [spaceB]);
        expect(bVisibleFromA.rows[0]!.c).toBe(0);
        const fileBFromA = await client.query<{ c: number }>("SELECT COUNT(*)::int AS c FROM cloud_files WHERE id = $1", [fileB]);
        expect(fileBFromA.rows[0]!.c).toBe(0);
      } finally {
        await client.query("ROLLBACK");
      }

      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)", [tenantB, userB]);
        const aVisibleFromB = await client.query<{ c: number }>("SELECT COUNT(*)::int AS c FROM filespaces WHERE org_id = $1", [tenantA]);
        expect(aVisibleFromB.rows[0]!.c).toBe(0);
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });

  test("composite tenant foreign keys reject cross-tenant team and filespace ownership", async () => {
    await withClient(async (client) => {
      const now = Date.now();
      // (team_id, org_id) must reference a team in the same org.
      await expectPgError(
        client.query(
          `INSERT INTO filespaces (id, org_id, team_id, owner_user_id, name, retention_days, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 'bad', 30, $5, $5)`,
          [crypto.randomUUID(), tenantA, teamB, userA, now],
        ),
        "23503",
      );
      // (filespace_id, org_id) must reference a filespace in the same org.
      await expectPgError(
        client.query(
          `INSERT INTO cloud_files (id, org_id, filespace_id, path, name, is_dir, size, created_by, created_at, updated_at)
           VALUES ($1, $2, $3, 'bad.txt', 'bad.txt', false, 1, $4, $5, $5)`,
          [crypto.randomUUID(), tenantA, spaceB, userA, now],
        ),
        "23503",
      );
    });
  });

  test("filespace permission catalogue is seeded for every role", async () => {
    await withClient(async (client) => {
      const rows = await client.query<{ key: string; permission: string }>(
        `SELECT r.key, rp.permission
           FROM role_permissions rp
           JOIN roles r ON r.id = rp.role_id
          WHERE r.org_id IS NULL AND rp.permission LIKE 'filespace.%'
          ORDER BY r.key, rp.permission`,
      );
      const byRole = new Map<string, Set<string>>();
      for (const row of rows.rows) {
        const set = byRole.get(row.key) ?? new Set<string>();
        set.add(row.permission);
        byRole.set(row.key, set);
      }
      expect([...byRole.get("org_admin") ?? []]).toContain("filespace.read");
      expect([...byRole.get("org_admin") ?? []]).toContain("filespace.delete");
      expect([...byRole.get("builder") ?? []]).toContain("filespace.write");
      expect([...byRole.get("operator") ?? []]).toContain("filespace.read");
      expect([...byRole.get("viewer") ?? []]).toContain("filespace.read");
      expect([...byRole.get("auditor") ?? []]).toContain("filespace.read");
      expect([...byRole.get("auditor") ?? []]).not.toContain("filespace.write");
    });
  });

  test("team-scoped list query: team A never leaks team B rows", async () => {
    await withClient(async (client) => {
      // Team B filespace is invisible when the request scope is tenant A / team A.
      const leakViaTeamB = await client.query<{ id: string }>(
        "SELECT id FROM filespaces WHERE org_id = $1 AND team_id = $2",
        [tenantA, teamB],
      );
      expect(leakViaTeamB.rows).toEqual([]);

      // A tenant-scoped membership join for tenant A returns only tenant A's team membership.
      const teamMemberships = await client.query<{ team_id: string }>(
        `SELECT DISTINCT tm.team_id FROM team_members tm
          WHERE tm.org_id = $1 AND tm.team_id = $2`,
        [tenantA, teamB],
      );
      expect(teamMemberships.rows).toEqual([]);
    });
  });

  test("partial unique index allows soft-delete name reuse but blocks live duplicates", async () => {
    await withClient(async (client) => {
      const now = Date.now();
      const live = crypto.randomUUID();
      await client.query(
        `INSERT INTO filespaces (id, org_id, team_id, owner_user_id, name, retention_days, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'reusable', 30, $5, $5)`,
        [live, tenantA, teamA, userA, now],
      );
      // A second live row with the same name in the same org hits the partial unique index (23505).
      await expectPgError(
        client.query(
          `INSERT INTO filespaces (id, org_id, team_id, owner_user_id, name, retention_days, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 'reusable', 30, $5, $5)`,
          [crypto.randomUUID(), tenantA, teamA, userA, now],
        ),
        "23505",
      );
      // Soft-deleting the live row frees the name (it leaves the partial index) for an active re-create.
      await client.query("UPDATE filespaces SET deleted_at = $1 WHERE id = $2", [now, live]);
      const recreated = crypto.randomUUID();
      await client.query(
        `INSERT INTO filespaces (id, org_id, team_id, owner_user_id, name, retention_days, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'reusable', 30, $5, $5)`,
        [recreated, tenantA, teamA, userA, now],
      );
      const found = await client.query<{ id: string }>("SELECT id FROM filespaces WHERE id = $1", [recreated]);
      expect(found.rows).toEqual([{ id: recreated }]);
      await client.query("DELETE FROM filespaces WHERE id = $1", [recreated]);
      await client.query("DELETE FROM filespaces WHERE id = $1", [live]);
    });
  });
});

afterAll(async () => {
  if (!url) return;
  await withClient(async (client) => {
    await client.query("DELETE FROM cloud_files WHERE org_id = ANY($1::text[])", [[tenantA, tenantB]]);
    await client.query("DELETE FROM filespaces WHERE org_id = ANY($1::text[])", [[tenantA, tenantB]]);
    await client.query("DELETE FROM teams WHERE id = ANY($1::text[])", [[teamA, teamB]]);
    await client.query("DELETE FROM orgs WHERE id = ANY($1::text[])", [[tenantA, tenantB]]);
    await client.query("DELETE FROM users WHERE id = ANY($1::text[])", [[userA, userB]]);
  });
});
