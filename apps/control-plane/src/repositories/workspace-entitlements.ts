// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import type { DatabasePort } from "../db/port";
import { randomId } from "../lib/crypto";
import { writeAuditInTransaction } from "../services/audit";

/** P0-M4a persistence for user-scoped workspace entitlements. */
export interface WorkspaceEntitlementRow {
  id: string;
  org_id: string;
  user_id: string;
  team_id: string;
  state: "pending" | "active" | "revoked";
  always_on: boolean | number;
  requested_at: number | null;
  decided_at: number | null;
  decided_by: string | null;
  revoked_at: number | null;
  revoke_reason: string | null;
  created_at: number;
  updated_at: number;
}

export interface WorkspaceEntitlementWithTeam extends WorkspaceEntitlementRow {
  team_name: string;
}

/**
 * New-org creator bootstrap. This intentionally accepts the caller's transaction so the
 * entitlement and its audit event commit or roll back with the org, owner membership and team.
 */
export async function bootstrapWorkspaceEntitlement(
  tx: DatabasePort,
  input: {
    orgId: string;
    userId: string;
    teamId: string;
    now: number;
    source: "dev_login" | "org_create";
  },
): Promise<string> {
  const id = randomId();
  await tx.run(
    `INSERT INTO workspace_entitlements
      (id, org_id, user_id, team_id, state, always_on, requested_at, decided_at, decided_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'active', FALSE, ?, ?, ?, ?, ?)`,
    [id, input.orgId, input.userId, input.teamId, input.now, input.now, input.userId, input.now, input.now],
  );
  await writeAuditInTransaction(tx, {
    orgId: input.orgId,
    actorType: "user",
    actorId: input.userId,
    action: "workspace_entitlement.bootstrap",
    resourceType: "workspace_entitlement",
    resourceId: id,
    outcome: "success",
    detail: { team_id: input.teamId, user_id: input.userId, source: input.source },
  });
  return id;
}

const SELECT_WITH_TEAM = `
  SELECT e.*, t.name AS team_name
    FROM workspace_entitlements e
    JOIN teams t ON t.id = e.team_id AND t.org_id = e.org_id
`;

export async function findWorkspaceEntitlement(
  ctx: AppContext,
  orgId: string,
  id: string,
): Promise<WorkspaceEntitlementWithTeam | undefined> {
  return (
    (await ctx.dbPort.get<WorkspaceEntitlementWithTeam>(
      `${SELECT_WITH_TEAM} WHERE e.org_id = ? AND e.id = ?`,
      [orgId, id],
    )) ?? undefined
  );
}

export async function findCurrentWorkspaceEntitlement(
  ctx: AppContext,
  orgId: string,
  userId: string,
): Promise<WorkspaceEntitlementWithTeam | undefined> {
  return (
    (await ctx.dbPort.get<WorkspaceEntitlementWithTeam>(
      `${SELECT_WITH_TEAM}
        WHERE e.org_id = ? AND e.user_id = ? AND e.state <> 'revoked'
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT 1`,
      [orgId, userId],
    )) ?? undefined
  );
}

/** Latest entitlement including revoked history, used by the applicant's `/me` view. */
export async function findLatestWorkspaceEntitlement(
  ctx: AppContext,
  orgId: string,
  userId: string,
): Promise<WorkspaceEntitlementWithTeam | undefined> {
  return (
    (await ctx.dbPort.get<WorkspaceEntitlementWithTeam>(
      `${SELECT_WITH_TEAM}
        WHERE e.org_id = ? AND e.user_id = ?
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT 1`,
      [orgId, userId],
    )) ?? undefined
  );
}

export async function findNonRevokedWorkspaceEntitlement(
  ctx: AppContext,
  orgId: string,
  userId: string,
): Promise<WorkspaceEntitlementRow | undefined> {
  return (
    (await ctx.dbPort.get<WorkspaceEntitlementRow>(
      `SELECT * FROM workspace_entitlements
        WHERE org_id = ? AND user_id = ? AND state <> 'revoked'
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [orgId, userId],
    )) ?? undefined
  );
}

export async function hasActiveWorkspaceEntitlement(
  db: DatabasePort,
  orgId: string,
  userId: string,
  teamId: string,
): Promise<boolean> {
  return (
    (await db.get<{ id: string }>(
      `SELECT id FROM workspace_entitlements
        WHERE org_id = ? AND user_id = ? AND team_id = ? AND state = 'active'
        LIMIT 1`,
      [orgId, userId, teamId],
    )) !== null
  );
}

export async function listWorkspaceEntitlements(
  ctx: AppContext,
  input: {
    orgId: string;
    state?: "pending" | "active" | "revoked";
    teamId?: string;
    teamIds?: string[];
    offset: number;
    limit: number;
  },
): Promise<{ rows: WorkspaceEntitlementWithTeam[]; nextOffset: number | null }> {
  if (input.teamIds && input.teamIds.length === 0) return { rows: [], nextOffset: null };
  const where = ["e.org_id = ?"];
  const params: unknown[] = [input.orgId];
  if (input.state) {
    where.push("e.state = ?");
    params.push(input.state);
  }
  if (input.teamId) {
    where.push("e.team_id = ?");
    params.push(input.teamId);
  }
  if (input.teamIds) {
    where.push(`e.team_id IN (${input.teamIds.map(() => "?").join(",")})`);
    params.push(...input.teamIds);
  }
  params.push(input.limit + 1, input.offset);
  const rows = await ctx.dbPort.all<WorkspaceEntitlementWithTeam>(
    `${SELECT_WITH_TEAM}
      WHERE ${where.join(" AND ")}
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT ? OFFSET ?`,
    params,
  );
  const hasMore = rows.length > input.limit;
  return {
    rows: hasMore ? rows.slice(0, input.limit) : rows,
    nextOffset: hasMore ? input.offset + input.limit : null,
  };
}

export async function insertWorkspaceEntitlement(
  ctx: AppContext,
  input: { orgId: string; userId: string; teamId: string; now: number },
): Promise<WorkspaceEntitlementWithTeam | undefined> {
  const id = randomId();
  try {
    await ctx.dbPort.withTenant(
      input.orgId,
      (tx) =>
        tx.run(
          `INSERT INTO workspace_entitlements
            (id, org_id, user_id, team_id, state, always_on, requested_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'pending', FALSE, ?, ?, ?)`,
          [id, input.orgId, input.userId, input.teamId, input.now, input.now, input.now],
        ),
      { userId: input.userId },
    );
  } catch (error) {
    // The partial unique index is the authoritative concurrency gate. A competing request may
    // have won between the route's pre-check and this insert, so return the existing row signal.
    if (await findNonRevokedWorkspaceEntitlement(ctx, input.orgId, input.userId)) return undefined;
    throw error;
  }
  const row = await findWorkspaceEntitlement(ctx, input.orgId, id);
  if (!row) return undefined;
  return row;
}

export async function decideWorkspaceEntitlement(
  ctx: AppContext,
  input: {
    orgId: string;
    id: string;
    state: "active" | "revoked";
    actorId: string;
    reason?: string | null;
    now: number;
  },
): Promise<WorkspaceEntitlementWithTeam | undefined> {
  const result = await ctx.dbPort.run(
    `UPDATE workspace_entitlements
        SET state = ?, decided_at = ?, decided_by = ?,
            revoked_at = CASE WHEN ? = 'revoked' THEN ? ELSE revoked_at END,
            revoke_reason = CASE WHEN ? = 'revoked' THEN ? ELSE revoke_reason END,
            updated_at = ?
      WHERE org_id = ? AND id = ? AND state = 'pending'`,
    [
      input.state,
      input.now,
      input.actorId,
      input.state,
      input.now,
      input.state,
      input.reason ?? null,
      input.now,
      input.orgId,
      input.id,
    ],
  );
  if (result.changes !== 1) return undefined;
  return findWorkspaceEntitlement(ctx, input.orgId, input.id);
}

export async function revokeWorkspaceEntitlement(
  ctx: AppContext,
  input: { orgId: string; id: string; actorId: string; reason: string; now: number },
): Promise<WorkspaceEntitlementWithTeam | undefined> {
  const result = await ctx.dbPort.run(
    `UPDATE workspace_entitlements
        SET state = 'revoked', decided_at = COALESCE(decided_at, ?), decided_by = COALESCE(decided_by, ?),
            revoked_at = ?, revoke_reason = ?, updated_at = ?
      WHERE org_id = ? AND id = ? AND state IN ('pending','active')`,
    [input.now, input.actorId, input.now, input.reason, input.now, input.orgId, input.id],
  );
  if (result.changes !== 1) return undefined;
  return findWorkspaceEntitlement(ctx, input.orgId, input.id);
}

export async function withdrawWorkspaceEntitlement(
  ctx: AppContext,
  input: { orgId: string; id: string; userId: string; now: number },
): Promise<boolean> {
  const result = await ctx.dbPort.run(
    `UPDATE workspace_entitlements
        SET state = 'revoked', revoked_at = ?, revoke_reason = 'withdrawn', updated_at = ?
      WHERE org_id = ? AND id = ? AND user_id = ? AND state = 'pending'`,
    [input.now, input.now, input.orgId, input.id, input.userId],
  );
  return result.changes === 1;
}

export async function updateAlwaysOn(
  ctx: AppContext,
  input: { orgId: string; id: string; alwaysOn: boolean; now: number },
): Promise<WorkspaceEntitlementWithTeam | undefined> {
  const result = await ctx.dbPort.run(
    `UPDATE workspace_entitlements
        SET always_on = ?, updated_at = ?
      WHERE org_id = ? AND id = ? AND state = 'active'`,
    [input.alwaysOn, input.now, input.orgId, input.id],
  );
  if (result.changes !== 1) return undefined;
  return findWorkspaceEntitlement(ctx, input.orgId, input.id);
}

export interface AlwaysOnQuotaProblem {
  reason:
    | "team_quota_missing"
    | "team_budget_exhausted"
    | "team_workspace_quota_exhausted"
    | "org_quota_missing"
    | "org_workspace_quota_exhausted";
  message: string;
  details: Record<string, unknown>;
}

/**
 * Existing quota tables do not have an always-on-specific allocation. For P0-M4a we use the
 * team workspace headroom and positive budget as the conservative billing/quota gate; this is
 * documented in KNOWN_GAPS until a dedicated always-on quota is introduced.
 */
export async function checkAlwaysOnQuota(
  ctx: AppContext,
  orgId: string,
  teamId: string,
): Promise<AlwaysOnQuotaProblem | null> {
  const teamQuota = await ctx.dbPort.get<{
    workspaces: number | string;
    budget_usd: number | string;
  }>("SELECT workspaces, budget_usd FROM team_quotas WHERE org_id = ? AND team_id = ?", [orgId, teamId]);
  if (!teamQuota) {
    return {
      reason: "team_quota_missing",
      message: "team quota is required before enabling always_on",
      details: { reason: "team_quota_missing", team_id: teamId },
    };
  }
  if (Number(teamQuota.budget_usd) <= 0) {
    return {
      reason: "team_budget_exhausted",
      message: "team budget must be positive before enabling always_on",
      details: { reason: "team_budget_exhausted", team_id: teamId, budget_usd: Number(teamQuota.budget_usd) },
    };
  }
  const teamUsage = await ctx.dbPort.get<{ c: number | string }>(
    "SELECT COUNT(*) AS c FROM workspaces WHERE org_id = ? AND team_id = ? AND deleted_at IS NULL",
    [orgId, teamId],
  );
  const used = Number(teamUsage?.c ?? 0);
  if (used >= Number(teamQuota.workspaces)) {
    return {
      reason: "team_workspace_quota_exhausted",
      message: "team workspace quota has no headroom for an always_on workspace",
      details: { reason: "team_workspace_quota_exhausted", team_id: teamId, used, limit: Number(teamQuota.workspaces) },
    };
  }
  const orgQuota = await ctx.dbPort.get<{ workspaces: number | string }>(
    "SELECT workspaces FROM org_quotas WHERE org_id = ?",
    [orgId],
  );
  if (!orgQuota) {
    return {
      reason: "org_quota_missing",
      message: "organization quota is required before enabling always_on",
      details: { reason: "org_quota_missing", org_id: orgId },
    };
  }
  {
    const orgUsage = await ctx.dbPort.get<{ c: number | string }>(
      "SELECT COUNT(*) AS c FROM workspaces WHERE org_id = ? AND deleted_at IS NULL",
      [orgId],
    );
    const orgUsed = Number(orgUsage?.c ?? 0);
    if (orgUsed >= Number(orgQuota.workspaces)) {
      return {
        reason: "org_workspace_quota_exhausted",
        message: "organization workspace quota has no headroom for an always_on workspace",
        details: { reason: "org_workspace_quota_exhausted", used: orgUsed, limit: Number(orgQuota.workspaces) },
      };
    }
  }
  return null;
}
