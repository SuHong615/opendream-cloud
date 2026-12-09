// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import { randomId } from "../lib/crypto";
import { jsonObject } from "../lib/json";

/**
 * P0-M6 notification feed.
 *
 * Cloud is the only writer; desktop/mobile are consumers. A user reads only their own rows unless
 * the caller has org_admin/auditor read scope (the route decides, the repository only filters).
 */
export type NotificationKind = "approval" | "task" | "system";

export interface NotificationRow {
  id: string;
  org_id: string;
  user_id: string;
  kind: NotificationKind;
  title: string;
  body: string;
  ref: unknown;
  read_at: number | null;
  created_at: number;
}

export interface CreateNotificationInput {
  orgId: string;
  userId: string;
  kind: NotificationKind;
  title: string;
  body?: string;
  ref?: Record<string, unknown>;
  now?: number;
}

export async function createNotification(ctx: AppContext, input: CreateNotificationInput): Promise<NotificationRow> {
  const id = randomId();
  const now = input.now ?? Date.now();
  await ctx.dbPort.withTenant(
    input.orgId,
    (tx) =>
      tx.run(
        `INSERT INTO notifications (id, org_id, user_id, kind, title, body, ref, read_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        [id, input.orgId, input.userId, input.kind, input.title, input.body ?? "", JSON.stringify(input.ref ?? {}), now],
      ),
    { userId: input.userId },
  );
  const row = await findNotification(ctx, input.orgId, id);
  if (!row) throw new Error("notification insert did not persist");
  return row;
}

export async function findNotification(
  ctx: AppContext,
  orgId: string,
  id: string,
): Promise<NotificationRow | undefined> {
  return (
    (await ctx.dbPort.get<NotificationRow>("SELECT * FROM notifications WHERE org_id = ? AND id = ?", [orgId, id])) ??
    undefined
  );
}

export async function listNotifications(
  ctx: AppContext,
  input: {
    orgId: string;
    /** Omit for tenant scope (org_admin / auditor); set to the principal for self scope. */
    userId?: string;
    unreadOnly?: boolean;
    limit: number;
    offset: number;
  },
): Promise<{ rows: NotificationRow[]; nextOffset: number | null }> {
  const where = ["org_id = ?"];
  const params: unknown[] = [input.orgId];
  if (input.userId) {
    where.push("user_id = ?");
    params.push(input.userId);
  }
  if (input.unreadOnly) where.push("read_at IS NULL");
  params.push(input.limit + 1, input.offset);
  const rows = await ctx.dbPort.all<NotificationRow>(
    `SELECT * FROM notifications
      WHERE ${where.join(" AND ")}
      ORDER BY created_at DESC, id DESC
      LIMIT ? OFFSET ?`,
    params,
  );
  const hasMore = rows.length > input.limit;
  return {
    rows: hasMore ? rows.slice(0, input.limit) : rows,
    nextOffset: hasMore ? input.offset + input.limit : null,
  };
}

/**
 * Mark one notification read. The update only fires when it is still unread, so repeated calls
 * keep the original `read_at` and are idempotent.
 */
export async function markNotificationRead(
  ctx: AppContext,
  input: { orgId: string; id: string; userId: string; now?: number },
): Promise<{ row: NotificationRow; changed: boolean } | undefined> {
  const now = input.now ?? Date.now();
  const result = await ctx.dbPort.run(
    `UPDATE notifications SET read_at = ?
      WHERE org_id = ? AND id = ? AND user_id = ? AND read_at IS NULL`,
    [now, input.orgId, input.id, input.userId],
  );
  const row = await findNotification(ctx, input.orgId, input.id);
  if (!row) return undefined;
  return { row, changed: result.changes === 1 };
}

/** Mark every unread notification of the caller read; returns only newly changed rows. */
export async function markAllNotificationsRead(
  ctx: AppContext,
  input: { orgId: string; userId: string; now?: number },
): Promise<number> {
  const now = input.now ?? Date.now();
  const result = await ctx.dbPort.run(
    `UPDATE notifications SET read_at = ?
      WHERE org_id = ? AND user_id = ? AND read_at IS NULL`,
    [now, input.orgId, input.userId],
  );
  return result.changes;
}

export function notificationRef(row: NotificationRow): Record<string, unknown> {
  return jsonObject(row.ref);
}
