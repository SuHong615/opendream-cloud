// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  ROLE_LABEL,
  TENANT_ROLES,
  staticPermissionsForRole,
  type TenantRole,
} from "@opendream-cloud/shared/permissions";
import { NAV, NAV_GROUPS, visibleNavigation, visibleNavigationGroups } from "../lib/navigation";
import { shouldFreezeP0Path } from "../lib/p0";

const CONSOLE_ROOT = resolve(import.meta.dir, "..");

function collectConsoleSources(directory: string): string[] {
  const sources: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next" || entry.name === "test") continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) sources.push(...collectConsoleSources(path));
    else if (/\.(ts|tsx)$/.test(entry.name)) sources.push(path);
  }
  return sources;
}

const CONSOLE_SOURCES = collectConsoleSources(CONSOLE_ROOT);

describe("console shared role catalogue", () => {
  test("A3 tenant role labels come from @opendream-cloud/shared with no console duplicate", () => {
    expect(Object.keys(ROLE_LABEL).sort()).toEqual([...TENANT_ROLES].sort());
    expect(ROLE_LABEL).toEqual({
      org_admin: "组织管理员",
      team_admin: "团队管理员",
      builder: "构建者",
      operator: "运维",
      viewer: "查看者",
      auditor: "审计员",
    });

    for (const relativePath of [
      "components/app-shell.tsx",
      "app/org/page.tsx",
      "app/org/teams/page.tsx",
    ]) {
      const source = readFileSync(resolve(CONSOLE_ROOT, relativePath), "utf8");
      expect(source).toContain('from "@opendream-cloud/shared/permissions"');
    }

    const duplicateLabels: string[] = [];
    const localRoleDeclarations: string[] = [];
    const localTenantRoleDeclarations: string[] = [];
    for (const file of CONSOLE_SOURCES) {
      const relativePath = relative(CONSOLE_ROOT, file).replaceAll("\\", "/");
      const source = readFileSync(file, "utf8");
      for (const [role, label] of Object.entries(ROLE_LABEL)) {
        if (source.includes(`${role}: "${label}"`)) duplicateLabels.push(`${relativePath}:${role}`);
      }
      if (/\bconst\s+ROLE_LABEL\b/.test(source)) localRoleDeclarations.push(relativePath);
      if (/\bconst\s+TENANT_ROLES\b/.test(source)) localTenantRoleDeclarations.push(relativePath);
    }

    expect(duplicateLabels).toEqual([]);
    expect(localRoleDeclarations).toEqual([]);
    expect(localTenantRoleDeclarations).toEqual([]);
  });
});

describe("console permission-filtered navigation", () => {
  test("E4 six-role navigation visibility matrix", () => {
    const matrix = Object.fromEntries(
      TENANT_ROLES.map((role) => [
        role,
        visibleNavigation(staticPermissionsForRole(role)).map((item) => item.href),
      ]),
    ) as Record<TenantRole, string[]>;

    expect(matrix).toEqual({
      org_admin: ["/apps", "/employees", "/legions", "/workspaces", "/models", "/skills", "/mcp", "/files", "/org", "/audit", "/onboarding", "/deployments"],
      team_admin: ["/apps", "/employees", "/legions", "/workspaces", "/models", "/skills", "/mcp", "/files", "/org", "/deployments"],
      builder: ["/apps", "/employees", "/legions", "/workspaces", "/models", "/skills", "/mcp", "/files", "/org"],
      operator: ["/apps", "/employees", "/legions", "/workspaces", "/models", "/skills", "/mcp", "/files", "/org", "/deployments"],
      viewer: ["/apps", "/employees", "/legions", "/workspaces", "/skills", "/mcp", "/files", "/org", "/deployments"],
      auditor: ["/apps", "/employees", "/legions", "/skills", "/mcp", "/files", "/org", "/audit", "/onboarding", "/deployments"],
    });
    expect(NAV.every((item) => item.permissions.length > 0)).toBe(true);
    expect(visibleNavigation([])).toEqual([]);
    expect(visibleNavigation(["unrelated.permission"])).toEqual([]);
  });

  test("v3.1 navigation uses Work, Studio, Library and Admin groups", () => {
    expect(NAV_GROUPS.map((group) => group.label)).toEqual(["Work", "Studio", "Library", "Admin"]);
    const groups = visibleNavigationGroups(staticPermissionsForRole("org_admin"));
    expect(groups.map((group) => group.id)).toEqual(["work", "studio", "library", "admin"]);
    expect(groups.find((group) => group.id === "work")?.items.map((item) => item.href)).toEqual(["/apps", "/employees", "/legions"]);
    expect(groups.find((group) => group.id === "admin")?.items.map((item) => item.href)).toEqual(["/org", "/audit", "/onboarding", "/deployments"]);
  });
});
describe("v3.1 front doors", () => {
  test("P0 keeps Work, Studio, Admin, Library reachable while legacy pages stay frozen", () => {
    for (const path of ["/work", "/studio", "/admin", "/library", "/apps", "/deployments"]) {
      expect(shouldFreezeP0Path(path, { NODE_ENV: "production" })).toBe(false);
    }
    expect(shouldFreezeP0Path("/requirements", { NODE_ENV: "production" })).toBe(true);
    expect(shouldFreezeP0Path("/workflows", { NODE_ENV: "production" })).toBe(true);
  });
});