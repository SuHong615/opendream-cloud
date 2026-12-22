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

test("SQLite to Postgres DDL conversion (legacy helper)", () => {
  expect(toPostgresSql("PRAGMA foreign_keys = ON;\nCREATE TABLE t (seq INTEGER PRIMARY KEY AUTOINCREMENT);")).toContain("BIGSERIAL PRIMARY KEY");
  expect(toPostgresSql("PRAGMA foreign_keys = ON;")).not.toContain("PRAGMA");
});

describe.skipIf(!url)("Postgres schema migration", () => {
  test("PG-native full migration is idempotent and all tenant tables enforce RLS", async () => {
    const first = await migratePostgres(url!);
    const second = await migratePostgres(url!);
    expect(Array.isArray(first)).toBe(true);
    expect(second).toEqual([]);

    const client = new Client({ connectionString: url! });
    await client.connect();
    try {
      const tables = await client.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name",
      );
      const schemaTableNames = tables.rows.map((row) => row.table_name);
      expect(schemaTableNames.length).toBeGreaterThanOrEqual(30);
      console.log(`[pg-schema] public tables (${schemaTableNames.length}): ${schemaTableNames.join(", ")}`);

      // Keep an explicit critical-table floor in addition to catalog-driven discovery,
      // so a migration that drops a core table cannot pass just because the query returned fewer rows.
      const expectedTables = [
        "users",
        "orgs",
        "memberships",
        "api_keys",
        "workspaces",
        "workspace_events",
        "workspace_entitlements",
        "model_providers",
        "models",
        "model_policies",
        "model_policy_rules",
        "litellm_keys",
        "audit_logs",
        "usage_records",
        "idempotency_keys",
        "mcp_tool_policies",
        "mcp_call_logs",
        "org_quotas",
        "prompts",
        "desktop_pairings",
        "desktop_devices",
        "credentials",
        "outbox_events",
        "teams",
        "team_members",
        "team_quotas",
        "team_policies",
        "roles",
        "role_permissions",
        "sessions",
        "capabilities",
        "capability_grants",
        "approvals",
        "org_domains",
        "org_idp_configs",
        "group_role_map",
        "scim_tokens",
        "resource_acls",
        "tasks",
        "task_runs",
        "task_artifacts",
        "task_events",
        "devices",
        "device_sessions",
        "notifications",
        "filespaces",
        "cloud_files",
      ];
      expect(expectedTables.length).toBeGreaterThanOrEqual(30);
      for (const table of expectedTables) expect(schemaTableNames).toContain(table);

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
      expect(capabilityVersions).toBeDefined();
      expect(capabilityVersions).toMatchObject({
        relrowsecurity: true,
        relforcerowsecurity: true,
      });
      expect(capabilityVersions!.policy_count).toBeGreaterThan(0);
      console.log(
        `[pg-schema] capability_versions: RLS=${capabilityVersions!.relrowsecurity}, FORCE=${capabilityVersions!.relforcerowsecurity}, policies=${capabilityVersions!.policy_count}`
      );

      expect(tableNames.length).toBeGreaterThanOrEqual(30);
      const rlsViolations = tenantTables.rows
        .filter((row) => !row.relrowsecurity || !row.relforcerowsecurity || row.policy_count === 0)
        .map(
          (row) =>
            `${row.table_name}: relrowsecurity=${row.relrowsecurity}, relforcerowsecurity=${row.relforcerowsecurity}, policies=${row.policy_count}`,
        );
      expect(rlsViolations).toEqual([]);

      // users is global identity data and intentionally has no org_id, so it is not
      // covered by the catalog-driven tenant-table query above.
      const usersRls = await client.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(`
        SELECT cls.relrowsecurity, cls.relforcerowsecurity
        FROM pg_class cls
        JOIN pg_namespace ns ON ns.oid = cls.relnamespace
        WHERE ns.nspname = 'public'
          AND cls.relname = 'users'
          AND cls.relkind = 'r'
      `);
      expect(usersRls.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);

      const columns = await client.query<{ table_name: string; column_name: string }>(
        "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'team_id'",
      );
      const withTeam = new Set(columns.rows.map((row) => row.table_name));
      for (const table of ["workspaces", "usage_records", "api_keys", "model_policies", "model_providers", "capabilities"]) {
        expect(withTeam.has(table)).toBe(true);
      }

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
