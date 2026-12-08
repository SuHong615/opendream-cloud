// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { beforeAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import { migratePostgres } from "../src/db/postgres-migrate";

/**
 * P0-M4c PostgreSQL adversarial gate: FORCE RLS on the four new tables plus composite foreign
 * keys that make cross-tenant tool/connection/policy references impossible.
 */

const url = process.env.TEST_POSTGRES_URL;

if (!url) {
  console.warn("[pg-m4c] TEST_POSTGRES_URL is not set; skipping MCP gateway RLS tests.");
}

const orgA = crypto.randomUUID();
const orgB = crypto.randomUUID();
const userA = crypto.randomUUID();
const userB = crypto.randomUUID();
const teamA = crypto.randomUUID();
const teamB = crypto.randomUUID();
const connectionA = crypto.randomUUID();
const connectionB = crypto.randomUUID();
const toolA = crypto.randomUUID();
const toolB = crypto.randomUUID();

async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url! });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function asTenant<T>(orgId: string, fn: (client: Client) => Promise<T>): Promise<T> {
  return withClient(async (client) => {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)", [orgId, userA]);
    await client.query("SET ROLE opencode_app");
    try {
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      await client.query("RESET ROLE").catch(() => undefined);
    }
  });
}

async function seed(): Promise<void> {
  await withClient(async (client) => {
    const now = Date.now();
    for (const [org, user, team, label] of [
      [orgA, userA, teamA, "a"],
      [orgB, userB, teamB, "b"],
    ] as const) {
      await client.query("INSERT INTO users (id, email, display_name, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [user, `${label}-${user}@example.com`, label, now]);
      await client.query("INSERT INTO orgs (id, slug, name, kind, created_at) VALUES ($1, $2, $3, 'team', $4) ON CONFLICT DO NOTHING", [org, `${label}-${org.slice(0, 8)}`, `Org ${label}`, now]);
      await client.query("INSERT INTO teams (id, org_id, slug, name, is_default, created_at, updated_at) VALUES ($1, $2, 'default', 'Default', TRUE, $3, $3) ON CONFLICT DO NOTHING", [team, org, now]);
      await client.query("INSERT INTO memberships (id, org_id, user_id, role, status, created_at) VALUES ($1, $2, $3, 'org_admin', 'active', $4) ON CONFLICT DO NOTHING", [crypto.randomUUID(), org, user, now]);
    }
  });
}

describe.skipIf(!url)("P0-M4c MCP gateway PostgreSQL RLS and composite FKs", () => {
  beforeAll(async () => {
    await migratePostgres(url!);
    await seed();
    await asTenant(orgA, async (client) => {
      await client.query(
        "INSERT INTO mcp_connections (id, org_id, team_id, name, transport, endpoint, auth_secret_ref, state, created_by, created_at, updated_at) VALUES ($1, $2, $3, 'doclib-a', 'http', 'https://a.internal/mcp', 'env:A', 'active', $4, $5, $5)",
        [connectionA, orgA, teamA, userA, Date.now()],
      );
      await client.query(
        "INSERT INTO mcp_tools (id, org_id, connection_id, name, description, input_schema, access, risk, state, created_at, updated_at) VALUES ($1, $2, $3, 'search_docs', '检索', '{}'::jsonb, 'read', 'low', 'active', $4, $4)",
        [toolA, orgA, connectionA, Date.now()],
      );
    });
    await asTenant(orgB, async (client) => {
      await client.query(
        "INSERT INTO mcp_connections (id, org_id, team_id, name, transport, endpoint, auth_secret_ref, state, created_by, created_at, updated_at) VALUES ($1, $2, $3, 'doclib-b', 'http', 'https://b.internal/mcp', 'env:B', 'active', $4, $5, $5)",
        [connectionB, orgB, teamB, userB, Date.now()],
      );
      await client.query(
        "INSERT INTO mcp_tools (id, org_id, connection_id, name, description, input_schema, access, risk, state, created_at, updated_at) VALUES ($1, $2, $3, 'search_docs', '检索', '{}'::jsonb, 'read', 'low', 'active', $4, $4)",
        [toolB, orgB, connectionB, Date.now()],
      );
    });
  }, 120_000);

  test("M4C-PG-01 tenant A sees only its own connections/tools", async () => {
    const a = await asTenant(orgA, (client) => client.query<{ id: string }>("SELECT id FROM mcp_connections"));
    const b = await asTenant(orgB, (client) => client.query<{ id: string }>("SELECT id FROM mcp_connections"));
    expect(a.rows.map((row) => row.id)).toEqual([connectionA]);
    expect(b.rows.map((row) => row.id)).toEqual([connectionB]);
    const toolsA = await asTenant(orgA, (client) => client.query<{ id: string }>("SELECT id FROM mcp_tools"));
    expect(toolsA.rows.map((row) => row.id)).toEqual([toolA]);
  });

  test("M4C-PG-02 without tenant context FORCE RLS exposes zero rows", async () => {
    const counts = await withClient(async (client) => {
      await client.query("SET ROLE opencode_app");
      try {
        const result = await client.query<{ c: number }>("SELECT count(*)::int AS c FROM mcp_connections UNION ALL SELECT count(*)::int FROM mcp_tools UNION ALL SELECT count(*)::int FROM mcp_tool_invocations");
        return result.rows.map((row) => Number(row.c));
      } finally {
        await client.query("RESET ROLE").catch(() => undefined);
      }
    });
    expect(counts.every((count) => count === 0)).toBe(true);
  });

  test("M4C-PG-03 composite FK rejects a cross-tenant tool reference", async () => {
    await expect(
      asTenant(orgA, async (client) => {
        await client.query(
          "INSERT INTO mcp_tools (id, org_id, connection_id, name, description, input_schema, access, risk, state, created_at, updated_at) VALUES ($1, $2, $3, 'hijack', NULL, '{}'::jsonb, 'read', 'low', 'active', $4, $4)",
          [crypto.randomUUID(), orgA, connectionB, Date.now()],
        );
      }),
    ).rejects.toThrow();
  });

  test("M4C-PG-04 effect=ask policy is accepted and cross-tenant tool id is rejected", async () => {
    await asTenant(orgA, async (client) => {
      await client.query(
        `INSERT INTO mcp_tool_policies
           (id, org_id, server_id, tool_name, effect, subject_type, subject_id, subject_role, priority, created_by, created_at, updated_at, constraints, require_explicit_allow, tool_id, scope, reason)
         VALUES ($1, $2, $3, 'search_docs', 'ask', 'org', NULL, NULL, 100, $4, $5, $5, NULL, 1, $6, 'org', 'pilot')`,
        [crypto.randomUUID(), orgA, connectionA, userA, Date.now(), toolA],
      );
    });
    const ask = await asTenant(orgA, (client) => client.query<{ effect: string }>("SELECT effect FROM mcp_tool_policies WHERE tool_id = $1", [toolA]));
    expect(ask.rows[0]?.effect).toBe("ask");
    await expect(
      asTenant(orgA, async (client) => {
        await client.query(
          `INSERT INTO mcp_tool_policies
             (id, org_id, server_id, tool_name, effect, subject_type, subject_id, subject_role, priority, created_by, created_at, updated_at, constraints, require_explicit_allow, tool_id, scope, reason)
           VALUES ($1, $2, $3, 'search_docs', 'allow', 'org', NULL, NULL, 100, $4, $5, $5, NULL, 1, $6, 'org', NULL)`,
          [crypto.randomUUID(), orgA, connectionA, userA, Date.now(), toolB],
        );
      }),
    ).rejects.toThrow();
  });

  test("M4C-PG-05 invocation rows are tenant isolated", async () => {
    await asTenant(orgA, async (client) => {
      await client.query(
        "INSERT INTO mcp_tool_invocations (id, org_id, tool_id, connection_id, principal, status, request_id, latency_ms, approval_id, created_at) VALUES ($1, $2, $3, $4, $5, 'denied', 'req-a', 1, NULL, $6)",
        [crypto.randomUUID(), orgA, toolA, connectionA, userA, Date.now()],
      );
    });
    const a = await asTenant(orgA, (client) => client.query<{ c: number }>("SELECT count(*)::int AS c FROM mcp_tool_invocations"));
    const b = await asTenant(orgB, (client) => client.query<{ c: number }>("SELECT count(*)::int AS c FROM mcp_tool_invocations"));
    expect(Number(a.rows[0]?.c)).toBe(1);
    expect(Number(b.rows[0]?.c)).toBe(0);
  });
});
