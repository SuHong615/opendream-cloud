// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
//
// Scope: this gate covers default-deny behavior without tenant context and the
// opencode_app role's RLS bypass property. Table-level ENABLE+FORCE RLS and policy
// drift coverage lives in postgres-schema.test.ts.
import { beforeAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import { migratePostgres } from "../src/db/postgres-migrate";

const url = process.env.TEST_POSTGRES_URL;

if (!url) {
  console.warn("[pg-rls] TEST_POSTGRES_URL is not set; skipping RLS coverage drift gate.");
}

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

async function listOrgScopedTables(): Promise<string[]> {
  return withClient(async (client) => {
    const result = await client.query<{ table_name: string }>(
      `SELECT c.table_name
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
       WHERE c.table_schema = 'public' AND c.column_name = 'org_id' AND t.table_type = 'BASE TABLE'
       ORDER BY c.table_name`,
    );
    return result.rows.map((row) => row.table_name);
  });
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

describe.skipIf(!url)("PostgreSQL RLS coverage drift gate", () => {
  beforeAll(async () => {
    await migratePostgres(url!);
  }, 120_000);

  test("enumerates org-scoped tables", async () => {
    const tables = await listOrgScopedTables();
    expect(tables.length).toBeGreaterThan(0);
    expect(tables.length).toBeGreaterThanOrEqual(30);
  });

  test("opencode_app sees zero rows without tenant context and cannot bypass RLS", async () => {
    const tables = await listOrgScopedTables();
    await withAppRole(async (client) => {
      const appSettings = await client.query<{ name: string }>(
        "SELECT name FROM pg_settings WHERE name LIKE 'app.%'",
      );
      if (appSettings.rows.length > 0) {
        throw new Error(`app.* GUCs unexpectedly set: ${appSettings.rows.map((row) => row.name).join(", ")}`);
      }

      const role = await client.query<{ rolbypassrls: boolean }>(
        "SELECT rolbypassrls FROM pg_roles WHERE rolname = 'opencode_app'",
      );
      if (role.rows.length !== 1) throw new Error("opencode_app role missing");
      if (role.rows[0]!.rolbypassrls) throw new Error("opencode_app: rolbypassrls must be false");

      for (const table of tables) {
        const result = await client.query<{ c: number }>(
          `SELECT count(*)::int AS c FROM ${quoteIdentifier(table)}`,
        );
        const count = result.rows[0]?.c;
        if (count !== 0) {
          throw new Error(`table ${table}: expected 0 rows without tenant context, got ${String(count)}`);
        }
      }
    });
  });
});