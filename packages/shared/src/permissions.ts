// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
/**
 * P0-M2 tenant role catalogue and permission matrix (product v0.2 §3).
 *
 * The database is the runtime authority (`roles` + `role_permissions`); this module is the
 * seed/migration contract and the offline fallback used before the catalogue is readable.
 * The M2 test suite asserts that DB rows equal this matrix.
 *
 * Frozen intent:
 *   - builder: drafts and submits only (no publish);
 *   - operator: publishes / starts / stops / rolls back approved versions only, and can never
 *     edit source, prompts or model credentials;
 *   - team_admin: manages its own teams, never IdP / SCIM tokens / org-level credentials;
 *   - auditor: reads audit + usage, never workspace content.
 */
export const TENANT_ROLES = ["org_admin", "team_admin", "builder", "operator", "viewer", "auditor"] as const;
export type TenantRole = (typeof TENANT_ROLES)[number];

/** Canonical tenant-role labels shared by control-plane contracts and the console UI. */
export const ROLE_LABEL: Readonly<Record<TenantRole, string>> = {
  org_admin: "组织管理员",
  team_admin: "团队管理员",
  builder: "构建者",
  operator: "运维",
  viewer: "查看者",
  auditor: "审计员",
};

/** Legacy M1 values remain readable and are normalized in-process. */
export const LEGACY_ROLE_ALIASES: Readonly<Record<string, TenantRole>> = {
  owner: "org_admin",
  admin: "org_admin",
  member: "builder",
  viewer: "viewer",
};

export function canonicalRole(role: string): TenantRole | undefined {
  if ((TENANT_ROLES as readonly string[]).includes(role)) return role as TenantRole;
  return LEGACY_ROLE_ALIASES[role];
}

export const ORG_ADMIN_PERMISSIONS = [
  "org.read",
  "org.settings.update",
  "org.delete",
  "org.security.read",
  "member.invite",
  "member.remove",
  "role.assign",
  "team.read",
  "team.manage",
  "team.member.manage",
  "workspace.read.self",
  "workspace.read.any",
  "workspace.create",
  "workspace.access",
  "workspace.edit.self",
  "workspace.edit.any",
  "workspace.delete.self",
  "workspace.delete.other",
  "workspace.lifecycle",
  "workspace.publish",
  "apikey.create.self",
  "apikey.manage.other",
  "model.catalog.read",
  "model.catalog.read.all",
  "model.policy.manage",
  "model.budget.manage",
  "model.credential.manage",
  "credential.manage",
  "prompt.edit",
  "prompt.publish",
  "skill.install",
  "skill.publish",
  "mcp.bind",
  "mcp.manage",
  "mcp.submit",
  "mcp.publish",
  "app.read",
  "app.use",
  "app.create",
  "app.manage",
  "app.draft",
  "app.submit",
  "app.publish",
  "app.deploy",
  "app.deployment.read",
  "app.deployment.manage",
  "app.entitlement.read",
  "app.entitlement.apply",
  "app.entitlement.approve",
  "app.entitlement.revoke",
  "eval.run",
  "usage.read.self",
  "usage.read.team",
  "usage.read.org",
  "usage.export",
  "audit.read.org",
  "approval.read",
  "approval.decide",
  "idp.manage",
  "scim.manage",
  "domain.manage",
  "capability.read",
  "capability.create",
  "capability.manage",
  "capability.publish",
  "capability.grant",
  "capability.use",
  "workspace.entitlement.read",
  "workspace.entitlement.apply",
  "workspace.entitlement.approve",
  "workspace.entitlement.revoke",
  "workspace.entitlement.always_on",
  "quota.manage",
] as const;

export const ROLE_PERMISSIONS: Readonly<Record<TenantRole, readonly string[]>> = {
  org_admin: ORG_ADMIN_PERMISSIONS,
  team_admin: [
    "org.read",
    "member.invite",
    "team.read",
    "team.manage",
    "team.member.manage",
    "capability.use",
    "workspace.entitlement.read",
    "workspace.entitlement.approve",
    "workspace.entitlement.revoke",
    "capability.read",
    "workspace.read.any",
    "workspace.create",
    "workspace.access",
    "workspace.edit.any",
    "workspace.delete.other",
    "workspace.lifecycle",
    "workspace.publish",
    "apikey.create.self",
    "model.catalog.read",
    "model.catalog.read.all",
    "prompt.edit",
    "prompt.publish",
    "skill.install",
    "mcp.bind",
    "mcp.manage",
    "mcp.submit",
    "mcp.publish",
    "app.read",
    "app.use",
    "app.create",
    "app.manage",
    "app.draft",
    "app.submit",
    "app.publish",
    "app.deploy",
    "app.deployment.read",
    "app.deployment.manage",
    "app.entitlement.read",
    "app.entitlement.apply",
    "app.entitlement.approve",
    "app.entitlement.revoke",
    "eval.run",
    "usage.read.self",
    "usage.read.team",
    "approval.read",
    "approval.decide",
    "capability.manage",
  ],
  builder: [
    "org.read",
    "team.read",
    "workspace.read.self",
    "workspace.create",
    "workspace.access",
    "workspace.edit.self",
    "apikey.create.self",
    "model.catalog.read",
    "prompt.edit",
    "skill.install",
    "mcp.bind",
    "mcp.submit",
    "app.read",
    "app.use",
    "app.create",
    "app.manage",
    "app.draft",
    "app.submit",
    "app.entitlement.read",
    "app.entitlement.apply",
    "eval.run",
    "usage.read.self",
    "approval.read",
    "capability.read",
    "capability.create",
    "capability.use",
    "workspace.entitlement.read.self",
    "workspace.entitlement.apply",
  ],
  operator: [
    "org.read",
    "team.read",
    "workspace.read.any",
    "workspace.access",
    "workspace.lifecycle",
    "workspace.publish",
    "model.catalog.read",
    "model.catalog.read.all",
    "skill.install",
    "mcp.bind",
    "mcp.publish",
    "app.read",
    "app.use",
    "app.publish",
    "app.deploy",
    "app.deployment.read",
    "app.deployment.manage",
    "eval.run",
    "usage.read.self",
    "approval.read",
    "capability.read",
    "capability.publish",
    "capability.use",
  ],
  viewer: [
    "org.read",
    "team.read",
    "workspace.read.self",
    "app.read",
    "app.use",
    "app.deployment.read",
    "usage.read.self",
    "capability.read",
  ],
  auditor: [
    "org.read",
    "team.read",
    "org.security.read",
    "audit.read.org",
    "usage.read.org",
    "usage.export",
    "workspace.entitlement.read",
    "app.read",
    "app.deployment.read",
    "app.entitlement.read",
    "approval.read",
    "capability.read",
  ],
};

export const ALL_PERMISSIONS: readonly string[] = Array.from(
  new Set(Object.values(ROLE_PERMISSIONS).flat()),
).sort();

export function staticPermissionsForRole(role: string): string[] {
  const canonical = canonicalRole(role);
  if (!canonical) return [];
  return [...ROLE_PERMISSIONS[canonical]];
}
