// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyRequest } from "fastify";
import type { AppContext } from "../context";
import type { Principal } from "../types";
import { forbidden } from "../lib/errors";
import { canonicalRole, staticPermissionsForRole, type TenantRole } from "../lib/permissions";
import { auditFromRequest } from "./audit";

/**
 * DB-backed role -> permission lookup with a process-local cache.
 *
 * The database is authoritative (`roles` / `role_permissions`); the static matrix is only a
 * fallback for a database that has not been seeded yet (and the source of the migration seed).
 * Cache invalidation is explicit: role/permission edits call `invalidatePermissionCache()`.
 */
const permissionCache = new Map<TenantRole, string[]>();

export function invalidatePermissionCache(role?: string | TenantRole): void {
  if (role === undefined) {
    permissionCache.clear();
    return;
  }
  const canonical = canonicalRole(role);
  if (canonical) permissionCache.delete(canonical);
}

export async function permissionsForRole(ctx: AppContext, role: string, orgId: string): Promise<string[]> {
  const canonical = canonicalRole(role);
  if (!canonical) return [];
  const cached = permissionCache.get(canonical);
  if (cached) return cached;
  let rows: Array<{ permission: string }> = [];
  try {
    rows = await ctx.dbPort.withTenant(
      orgId,
      (tx) =>
        tx.all<{ permission: string }>(
          `SELECT rp.permission
             FROM roles r
             JOIN role_permissions rp ON rp.role_id = r.id
            WHERE r.org_id IS NULL AND r.key = ?
            ORDER BY rp.permission`,
          [canonical],
        ),
      { userId: undefined },
    );
  } catch (error) {
    console.error("[authz] permission lookup failed; using static matrix", error);
  }
  const permissions = rows.length > 0 ? rows.map((row) => row.permission) : staticPermissionsForRole(canonical);
  permissionCache.set(canonical, permissions);
  return permissions;
}

export async function hasPermission(ctx: AppContext, principal: Principal, permission: string): Promise<boolean> {
  const permissions = await permissionsForRole(ctx, principal.role, principal.orgId);
  return permissions.includes(permission);
}

/**
 * Permission gate for route handlers. Denials are audited (frozen: every refusal writes audit)
 * and return `403 forbidden`; cross-tenant existence checks stay in the repository layer (404).
 */
export async function requirePermission(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  permission: string,
  resource?: { type: string; id?: string | null },
): Promise<void> {
  if (await hasPermission(ctx, principal, permission)) return;
  auditFromRequest(ctx, {
    request,
    principal,
    action: "authz.denied",
    resourceType: resource?.type ?? "permission",
    resourceId: resource?.id ?? null,
    outcome: "denied",
    detail: { permission, role: principal.role },
  });
  throw forbidden(`Permission required: ${permission}`, { permission });
}
