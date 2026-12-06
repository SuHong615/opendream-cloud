// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import { migratePostgres } from "../src/db/postgres-migrate";
import { backfillTeams } from "../src/db/backfill-teams";
import { PostgresPort } from "../src/db/port";
import type { AppContext } from "../src/context";
import { createCapability, deleteCapability, getCapability, listCapabilities, updateCapability } from "../src/repositories/capabilities";

const url = process.env.TEST_POSTGRES_URL;

if (!url) {
  // Explicit, visible skip: local runs without PostgreSQL must not silently pass.
  console.warn("[pg-tests] TEST_POSTGRES_URL is not set; skipping PostgreSQL RLS/backfill/FK/idempotency tests. Set TEST_POSTGRES_URL=postgresql://... to run them.");
}

const orgA = crypto.randomUUID();
const orgB = crypto.randomUUID();
const userA = crypto.randomUUID();
const userB = crypto.randomUUID();
const workspaceA = crypto.randomUUID();
const workspaceB = crypto.randomUUID();
const teamA = crypto.randomUUID();
const teamB = crypto.randomUUID();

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

async function seedTenantA(client: Client): Promise<void> {
  const now = Date.now();
  await client.query("INSERT INTO users (id, email, display_name, created_at) VALUES ($1, $2, 'A', $3) ON CONFLICT DO NOTHING", [userA, `a-${userA}@example.com`, now]);
  await client.query("INSERT INTO users (id, email, display_name, created_at) VALUES ($1, $2, 'B', $3) ON CONFLICT DO NOTHING", [userB, `b-${userB}@example.com`, now]);
  await client.query("INSERT INTO orgs (id, slug, name, kind, created_at) VALUES ($1, $2, 'Tenant A', 'team', $3) ON CONFLICT DO NOTHING", [orgA, `a-${orgA.slice(0, 8)}`, now]);
  await client.query("INSERT INTO orgs (id, slug, name, kind, created_at) VALUES ($1, $2, 'Tenant B', 'team', $3) ON CONFLICT DO NOTHING", [orgB, `b-${orgB.slice(0, 8)}`, now]);
  await client.query("INSERT INTO memberships (id, org_id, user_id, role, status, created_at) VALUES ($1, $2, $3, 'owner', 'active', $4) ON CONFLICT DO NOTHING", [crypto.randomUUID(), orgA, userA, now]);
  await client.query("INSERT INTO memberships (id, org_id, user_id, role, status, created_at) VALUES ($1, $2, $3, 'owner', 'active', $4) ON CONFLICT DO NOTHING", [crypto.randomUUID(), orgB, userB, now]);
  await client.query("INSERT INTO teams (id, org_id, slug, name, is_default, created_at, updated_at) VALUES ($1, $2, 'default', 'Default', TRUE, $3, $3) ON CONFLICT DO NOTHING", [teamA, orgA, now]);
  await client.query("INSERT INTO teams (id, org_id, slug, name, is_default, created_at, updated_at) VALUES ($1, $2, 'default', 'Default', TRUE, $3, $3) ON CONFLICT DO NOTHING", [teamB, orgB, now]);
  await client.query(
    `INSERT INTO workspaces (id, org_id, owner_user_id, display_name, slug, state, host, image, image_digest, created_at, updated_at)
     VALUES ($1, $2, $3, 'A workspace', 'a', 'ready', $4, 'img', 'sha256:test', $5, $5) ON CONFLICT DO NOTHING`,
    [workspaceA, orgA, userA, `w-a-${workspaceA.slice(0, 8)}`, now],
  );
  await client.query(
    `INSERT INTO workspaces (id, org_id, owner_user_id, display_name, slug, state, host, image, image_digest, created_at, updated_at)
     VALUES ($1, $2, $3, 'B workspace', 'b', 'ready', $4, 'img', 'sha256:test', $5, $5) ON CONFLICT DO NOTHING`,
    [workspaceB, orgB, userB, `w-b-${workspaceB.slice(0, 8)}`, now],
  );
}

describe.skipIf(!url)("PostgreSQL RLS / constraints / team backfill", () => {
  beforeAll(async () => {
    await migratePostgres(url!);
    // Idempotent migration runner: a second pass is a no-op.
    const second = await migratePostgres(url!);
    expect(second).toEqual([]);
    // Raw DDL idempotency: every file can be executed again without error.
    await migratePostgres(url!, { applyRawTwice: true });
    await withClient(seedTenantA);
  }, 120_000);

  test("without app.org_id opencode_app sees zero rows; with A it cannot see B", async () => {
    await withAppRole(async (client) => {
      const none = await client.query<{ c: number }>("SELECT COUNT(*)::int AS c FROM workspaces");
      expect(none.rows[0]!.c).toBe(0);

      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)", [orgA, userA]);
        const rows = await client.query<{ id: string; org_id: string }>("SELECT id, org_id FROM workspaces");
        expect(rows.rows.map((row) => row.id)).toContain(workspaceA);
        expect(rows.rows.map((row) => row.id)).not.toContain(workspaceB);
        expect(rows.rows.every((row) => row.org_id === orgA)).toBe(true);
        const orgs = await client.query<{ id: string }>("SELECT id FROM orgs");
        expect(orgs.rows.map((row) => row.id)).toEqual([orgA]);
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });

  test("composite FK rejects a team from another org", async () => {
    await withAppRole(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.org_id', $1, true)", [orgA]);
        await expect(
          client.query(
            `INSERT INTO workspaces (id, org_id, team_id, owner_user_id, display_name, slug, state, host, image, image_digest, created_at, updated_at)
             VALUES ($1, $2, $3, $4, 'cross-team', 'cross-team', 'ready', $5, 'img', 'sha256:test', $6, $6)`,
            [crypto.randomUUID(), orgA, teamB, userA, `w-cross-${crypto.randomUUID().slice(0, 8)}`, Date.now()],
          ),
        ).rejects.toThrow();
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });

  test("composite FK accepts the org's own team", async () => {
    await withAppRole(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.org_id', $1, true)", [orgA]);
        await client.query(
          `INSERT INTO workspaces (id, org_id, team_id, owner_user_id, display_name, slug, state, host, image, image_digest, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 'own-team', 'own-team', 'ready', $5, 'img', 'sha256:test', $6, $6)`,
          [crypto.randomUUID(), orgA, teamA, userB, `w-own-${crypto.randomUUID().slice(0, 8)}`, Date.now()],
        );
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });

  test("team backfill is idempotent and maps memberships", async () => {
    const owner = crypto.randomUUID();
    const admin = crypto.randomUUID();
    const member = crypto.randomUUID();
    const org = crypto.randomUUID();
    const workspace = crypto.randomUUID();
    const apiKey = crypto.randomUUID();
    const policy = crypto.randomUUID();
    const now = Date.now();
    await withClient(async (client) => {
      await client.query("INSERT INTO orgs (id, slug, name, kind, created_at) VALUES ($1, $2, 'Backfill Org', 'team', $3)", [org, `bf-${org.slice(0, 8)}`, now]);
      for (const [id, role, label] of [
        [owner, "owner", "owner"],
        [admin, "admin", "admin"],
        [member, "member", "member"],
      ] as const) {
        await client.query("INSERT INTO users (id, email, display_name, created_at) VALUES ($1, $2, $3, $4)", [id, `${label}-${id}@example.com`, label, now]);
        await client.query("INSERT INTO memberships (id, org_id, user_id, role, status, created_at) VALUES ($1, $2, $3, $4, 'active', $5)", [crypto.randomUUID(), org, id, role, now]);
      }
      await client.query(
        `INSERT INTO workspaces (id, org_id, owner_user_id, display_name, slug, state, host, image, image_digest, created_at, updated_at)
         VALUES ($1, $2, $3, 'bf', 'bf', 'ready', $4, 'img', 'sha256:test', $5, $5)`,
        [workspace, org, owner, `w-bf-${workspace.slice(0, 8)}`, now],
      );
      await client.query(
        `INSERT INTO usage_records (id, org_id, request_id, cost_usd, occurred_at, ingested_at) VALUES ($1, $2, $3, 1.25, $4, $4)`,
        [crypto.randomUUID(), org, `req-${crypto.randomUUID()}`, now],
      );
      await client.query(
        `INSERT INTO api_keys (id, org_id, user_id, name, prefix, key_hash, created_at) VALUES ($1, $2, $3, 'bf', $4, 'hash', $5)`,
        [apiKey, org, owner, `ock_${apiKey.slice(0, 10)}`, now],
      );
      await client.query(
        `INSERT INTO model_policies (id, org_id, name, is_default, enforcement, created_at, updated_at) VALUES ($1, $2, 'Default', 1, 'enforce', $3, $3)`,
        [policy, org, now],
      );
      const provider = await client.query<{ id: string }>(
        `INSERT INTO model_providers (id, org_id, name, kind, base_url, created_at, updated_at) VALUES ($1, NULL, $2, 'openai_compatible', 'https://example.com/v1', $3, $3) RETURNING id`,
        [crypto.randomUUID(), `platform-${crypto.randomUUID()}`, now],
      );
      expect(provider.rows[0]!.id).toBeString();
    });

    const first = await withClient(backfillTeams);
    expect(first.orgs).toBeGreaterThan(0);
    await withClient(backfillTeams); // second run must not duplicate rows

    await withClient(async (client) => {
      const teams = await client.query<{ id: string; is_default: boolean }>("SELECT id, is_default FROM teams WHERE org_id = $1", [org]);
      expect(teams.rows.length).toBe(1);
      expect(teams.rows[0]!.is_default).toBe(true);
      const teamId = teams.rows[0]!.id;
      const members = await client.query<{ user_id: string; role: string }>("SELECT user_id, role FROM team_members WHERE team_id = $1 ORDER BY user_id", [teamId]);
      expect(members.rows.length).toBe(3);
      const roles = Object.fromEntries(members.rows.map((row) => [row.user_id, row.role]));
      expect(roles[owner]).toBe("team_admin");
      expect(roles[admin]).toBe("team_admin");
      expect(roles[member]).toBe("viewer");
      expect((await client.query<{ team_id: string }>("SELECT team_id FROM workspaces WHERE id = $1", [workspace])).rows[0]!.team_id).toBe(teamId);
      expect((await client.query<{ team_id: string }>("SELECT team_id FROM usage_records WHERE org_id = $1", [org])).rows[0]!.team_id).toBe(teamId);
      expect((await client.query<{ team_id: string }>("SELECT team_id FROM api_keys WHERE id = $1", [apiKey])).rows[0]!.team_id).toBe(teamId);
      expect((await client.query<{ team_id: string }>("SELECT team_id FROM model_policies WHERE id = $1", [policy])).rows[0]!.team_id).toBe(teamId);
      // Platform-level providers stay team-less.
      const platform = await client.query<{ c: number }>("SELECT COUNT(*)::int AS c FROM model_providers WHERE org_id IS NULL AND team_id IS NOT NULL");
      expect(platform.rows[0]!.c).toBe(0);
    });
  });

  test("capability catalogue CRUD works under a tenant", async () => {
    const port = new PostgresPort(url!);
    const ctx = { dbPort: port } as unknown as AppContext;
    const org = crypto.randomUUID();
    await withClient(async (client) => {
      await client.query("INSERT INTO orgs (id, slug, name, kind, created_at) VALUES ($1, $2, 'Cap Org', 'team', $3)", [org, `cap-${org.slice(0, 8)}`, Date.now()]);
    });
    try {
      const created = await createCapability(ctx, org, { key: "vision", name: "Vision", category: "model", version: "1" });
      expect(created.org_id).toBe(org);
      expect((await getCapability(ctx, org, created.id))?.key).toBe("vision");
      expect((await listCapabilities(ctx, org, { role: "org_admin" })).some((row) => row.id === created.id)).toBe(true);
      const updated = await updateCapability(ctx, org, created.id, { name: "Vision v2", enabled: false });
      expect(updated?.name).toBe("Vision v2");
      expect(await deleteCapability(ctx, org, created.id)).toBe(true);
      expect(await getCapability(ctx, org, created.id)).toBeNull();
    } finally {
      await port.close();
      await withClient((client) => client.query("DELETE FROM orgs WHERE id = $1", [org]));
    }
  });
});

afterAll(async () => {
  if (!url) return;
  await withClient(async (client) => {
    await client.query("DELETE FROM orgs WHERE id = ANY($1::text[])", [[orgA, orgB]]);
  });
});
