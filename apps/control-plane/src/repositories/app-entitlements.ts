// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import type { DatabasePort } from "../db/port";
import { randomId } from "../lib/crypto";
import { writeAuditInTransaction } from "../services/audit";

export type AppEntitlementState = "pending" | "approved" | "rejected" | "revoked" | "expired";

export interface AppEntitlementRow {
  id: string;
  org_id: string;
  user_id: string;
  team_id: string;
  app_id: string;
  state: AppEntitlementState;
  support_reason: string | null;
  requested_at: number;
  decided_at: number | null;
  decided_by: string | null;
  revoked_at: number | null;
  revoke_reason: string | null;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface AppEntitlementWithNames extends AppEntitlementRow {
  team_name: string;
  app_name: string;
}

const SELECT_WITH_NAMES = `
  SELECT e.*, t.name AS team_name, a.name AS app_name
    FROM app_entitlements e
    JOIN teams t ON t.id = e.team_id AND t.org_id = e.org_id
    JOIN applications a ON a.id = e.app_id AND a.org_id = e.org_id
`;

export async function expireAppEntitlements(
  ctx: AppContext,
  orgId: string,
  now = Date.now(),
  auditContext: { requestId?: string | null } = {},
): Promise<string[]> {
  return ctx.dbPort.withTenant(orgId, async (tx) => {
    const candidates = await tx.all<{
      id: string;
      user_id: string;
      team_id: string;
      app_id: string;
      expires_at: number;
    }>(
      `SELECT id, user_id, team_id, app_id, expires_at
         FROM app_entitlements
        WHERE org_id = ? AND state = 'approved' AND expires_at IS NOT NULL AND expires_at <= ?`,
      [orgId, now],
    );
    const expiredIds: string[] = [];
    for (const candidate of candidates) {
      const result = await tx.run(
        `UPDATE app_entitlements SET state = 'expired', updated_at = ?
          WHERE org_id = ? AND id = ? AND state = 'approved'
            AND expires_at IS NOT NULL AND expires_at <= ?`,
        [now, orgId, candidate.id, now],
      );
      if (result.changes !== 1) continue;
      expiredIds.push(candidate.id);
      await writeAuditInTransaction(tx, {
        orgId,
        actorType: "system",
        actorId: null,
        action: "app_entitlement.expired",
        resourceType: "app_entitlement",
        resourceId: candidate.id,
        outcome: "success",
        requestId: auditContext.requestId ?? null,
        detail: {
          user_id: candidate.user_id,
          team_id: candidate.team_id,
          app_id: candidate.app_id,
          expires_at: candidate.expires_at,
        },
      });
    }
    return expiredIds;
  });
}

export async function findAppEntitlement(
  ctx: AppContext,
  orgId: string,
  id: string,
): Promise<AppEntitlementWithNames | null> {
  return ctx.dbPort.get<AppEntitlementWithNames>(`${SELECT_WITH_NAMES} WHERE e.org_id = ? AND e.id = ?`, [orgId, id]);
}

export async function findCurrentAppEntitlement(
  ctx: AppContext,
  orgId: string,
  userId: string,
  appId: string,
  teamId: string,
): Promise<AppEntitlementWithNames | null> {
  return ctx.dbPort.get<AppEntitlementWithNames>(
    `${SELECT_WITH_NAMES}
      WHERE e.org_id = ? AND e.user_id = ? AND e.app_id = ? AND e.team_id = ?
        AND e.state IN ('pending','approved') ORDER BY e.created_at DESC LIMIT 1`,
    [orgId, userId, appId, teamId],
  );
}

export async function hasActiveAppEntitlement(
  db: DatabasePort,
  orgId: string,
  userId: string,
  appId: string,
  teamId: string,
  now = Date.now(),
): Promise<boolean> {
  return (
    (await db.get<{ id: string }>(
      `SELECT id FROM app_entitlements
        WHERE org_id = ? AND user_id = ? AND app_id = ? AND team_id = ? AND state = 'approved'
          AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`,
      [orgId, userId, appId, teamId, now],
    )) !== null
  );
}

export async function listAppEntitlements(
  ctx: AppContext,
  input: {
    orgId: string;
    state?: AppEntitlementState;
    teamId?: string;
    teamIds?: string[];
    userId?: string;
    appId?: string;
    offset: number;
    limit: number;
  },
): Promise<{ rows: AppEntitlementWithNames[]; nextOffset: number | null }> {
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
    if (input.teamIds.length === 0) return { rows: [], nextOffset: null };
    where.push(`e.team_id IN (${input.teamIds.map(() => "?").join(",")})`);
    params.push(...input.teamIds);
  }
  if (input.userId) {
    where.push("e.user_id = ?");
    params.push(input.userId);
  }
  if (input.appId) {
    where.push("e.app_id = ?");
    params.push(input.appId);
  }
  params.push(input.limit + 1, input.offset);
  const rows = await ctx.dbPort.all<AppEntitlementWithNames>(
    `${SELECT_WITH_NAMES} WHERE ${where.join(" AND ")}
      ORDER BY e.created_at DESC, e.id DESC LIMIT ? OFFSET ?`,
    params,
  );
  const more = rows.length > input.limit;
  return { rows: more ? rows.slice(0, input.limit) : rows, nextOffset: more ? input.offset + input.limit : null };
}

export async function insertAppEntitlement(
  ctx: AppContext,
  input: {
    orgId: string;
    userId: string;
    teamId: string;
    appId: string;
    supportReason: string | null;
    expiresAt: number | null;
    now: number;
  },
): Promise<AppEntitlementWithNames | null> {
  const id = randomId();
  try {
    await ctx.dbPort.withTenant(
      input.orgId,
      (tx) =>
        tx.run(
          `INSERT INTO app_entitlements
            (id, org_id, user_id, team_id, app_id, state, support_reason, requested_at, expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
          [id, input.orgId, input.userId, input.teamId, input.appId, input.supportReason, input.now, input.expiresAt, input.now, input.now],
        ),
      { userId: input.userId },
    );
  } catch (error) {
    if (await findCurrentAppEntitlement(ctx, input.orgId, input.userId, input.appId, input.teamId)) return null;
    throw error;
  }
  return findAppEntitlement(ctx, input.orgId, id);
}

export async function decideAppEntitlement(
  ctx: AppContext,
  input: {
    orgId: string;
    id: string;
    state: "approved" | "rejected";
    actorId: string;
    reason: string | null;
    now: number;
  },
): Promise<AppEntitlementWithNames | null> {
  const result = await ctx.dbPort.run(
    `UPDATE app_entitlements
        SET state = ?, decided_at = ?, decided_by = ?, revoke_reason = ?, updated_at = ?
      WHERE org_id = ? AND id = ? AND state = 'pending'`,
    [input.state, input.now, input.actorId, input.reason, input.now, input.orgId, input.id],
  );
  return result.changes === 1 ? findAppEntitlement(ctx, input.orgId, input.id) : null;
}

export async function revokeAppEntitlement(
  ctx: AppContext,
  input: { orgId: string; id: string; actorId: string; reason: string; now: number },
): Promise<AppEntitlementWithNames | null> {
  const result = await ctx.dbPort.run(
    `UPDATE app_entitlements
        SET state = 'revoked', decided_at = COALESCE(decided_at, ?), decided_by = COALESCE(decided_by, ?),
            revoked_at = ?, revoke_reason = ?, updated_at = ?
      WHERE org_id = ? AND id = ? AND state = 'approved'`,
    [input.now, input.actorId, input.now, input.reason, input.now, input.orgId, input.id],
  );
  return result.changes === 1 ? findAppEntitlement(ctx, input.orgId, input.id) : null;
}
