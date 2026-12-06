// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { describe, expect, test } from "bun:test";
import { Client } from "pg";
import { migratePostgres, toPostgresSql } from "../src/db/postgres-migrate";

const url = process.env.TEST_POSTGRES_URL;

if (!url) {
  console.warn("[pg-schema] TEST_POSTGRES_URL is not set; skipping PostgreSQL schema tests (set TEST_POSTGRES_URL=postgresql://...).");
}

test("SQLite→Postgres DDL 转换（legacy helper）", () => {
  expect(toPostgresSql("PRAGMA foreign_keys = ON;\nCREATE TABLE t (seq INTEGER PRIMARY KEY AUTOINCREMENT);")).toContain("BIGSERIAL PRIMARY KEY");
  expect(toPostgresSql("PRAGMA foreign_keys = ON;")).not.toContain("PRAGMA");
});

describe.skipIf(!url)("Postgres schema 迁移", () => {
  test("PG-native 全量迁移可幂等执行，且所有 org_id 表启用强制 RLS", async () => {
    const first = await migratePostgres(url!);
    const second = await migratePostgres(url!);
    expect(Array.isArray(first)).toBe(true);
    expect(second).toEqual([]);

    const client = new Client({ connectionString: url! });
    await client.connect();
    try {
      // Catalog-driven drift gate: any new public table with an org_id column must have
      // ENABLE + FORCE RLS and at least one policy. capability_versions is picked up
      // automatically when the M3 migration is present.
      const tenantTables = await client.query<{
        table_name: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        policy_count: number;
      }>(`
        SELECT
          cls.relname AS table_name,
          cls.relrowsecurity,
          cls.relforcerowsecurity,
          COUNT(pol.policyname)::int AS policy_count
        FROM pg_class cls
        JOIN pg_namespace ns ON ns.oid = cls.relnamespace
        LEFT JOIN pg_policies pol
          ON pol.schemaname = ns.nspname
         AND pol.tablename = cls.relname
        WHERE ns.nspname = 'public'
          AND cls.relkind IN ('r', 'p')
          AND EXISTS (
            SELECT 1
            FROM pg_attribute att
            WHERE att.attrelid = cls.oid
              AND att.attname = 'org_id'
              AND att.attnum > 0
              AND NOT att.attisdropped
          )
        GROUP BY cls.relname, cls.relrowsecurity, cls.relforcerowsecurity
        ORDER BY cls.relname
      `);

      const tableNames = tenantTables.rows.map((row) => row.table_name);
      console.log(`[pg-schema] org_id tables (${tableNames.length}): ${tableNames.join(", ")}`);
      const capabilityVersions = tenantTables.rows.find((row) => row.table_name === "capability_versions");
      console.log(
        capabilityVersions
          ? `[pg-schema] capability_versions: RLS=${capabilityVersions.relrowsecurity}, FORCE=${capabilityVersions.relforcerowsecurity}, policies=${capabilityVersions.policy_count}`
          : "[pg-schema] capability_versions: not installed (M3 branch only)",
      );

      expect(tableNames.length).toBeGreaterThan(0);
      const rlsViolations = tenantTables.rows
        .filter((row) => !row.relrowsecurity || !row.relforcerowsecurity || row.policy_count === 0)
        .map(
          (row) =>
            `${row.table_name}: relrowsecurity=${row.relrowsecurity}, relforcerowsecurity=${row.relforcerowsecurity}, policies=${row.policy_count}`,
        );
      expect(rlsViolations).toEqual([]);

      const roles = await client.query<{ rolname: string; rolbypassrls: boolean }>(
        "SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname IN ('opencode_app','opencode_platform') ORDER BY rolname",
      );
      expect(roles.rows).toEqual([
        { rolname: "opencode_app", rolbypassrls: false },
        { rolname: "opencode_platform", rolbypassrls: true },
      ]);

      const functions = await client.query<{ proname: string }>(
        "SELECT proname FROM pg_proc WHERE proname IN ('app_resolve_org_by_domain','app_find_user_by_email','app_ensure_user')",
      );
      expect(functions.rows.map((row) => row.proname).sort()).toEqual([
        "app_ensure_user",
        "app_find_user_by_email",
        "app_resolve_org_by_domain",
      ]);

      const seededRoles = await client.query<{ key: string }>(
        "SELECT key FROM roles WHERE org_id IS NULL AND key = ANY($1::text[]) ORDER BY key",
        [["org_admin", "team_admin", "builder", "operator", "viewer", "auditor"]],
      );
      expect(seededRoles.rows.map((row) => row.key)).toEqual(["auditor", "builder", "operator", "org_admin", "team_admin", "viewer"]);
    } finally {
      await client.end();
    }
  });
});
