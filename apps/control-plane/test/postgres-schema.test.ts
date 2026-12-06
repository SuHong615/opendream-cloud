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
  test("PG-native 全量迁移可幂等执行", async () => {
    const first = await migratePostgres(url!);
    const second = await migratePostgres(url!);
    expect(Array.isArray(first)).toBe(true);
    expect(second).toEqual([]);
    const client = new Client({ connectionString: url! });
    await client.connect();
    try {
      const tables = await client.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
      const names = new Set(tables.rows.map((row) => row.table_name));
      const expected = [
        // translated SQLite set
        "users",
        "orgs",
        "memberships",
        "api_keys",
        "workspaces",
        "workspace_events",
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
        // P0-M1 additions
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
      ];
      for (const table of expected) {
        if (!names.has(table)) throw new Error(`missing table: ${table}; have: ${[...names].sort().join(",")}`);
        expect(names.has(table)).toBe(true);
      }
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
      const rls = await client.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname IN ('workspaces','memberships','teams','capability_grants','approvals')",
      );
      expect(rls.rows.length).toBe(5);
      for (const row of rls.rows) {
        expect(row.relrowsecurity).toBe(true);
        expect(row.relforcerowsecurity).toBe(true);
      }
    } finally {
      await client.end();
    }
  });
});
