// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import { ApiError } from "../lib/errors";
import { randomId } from "../lib/crypto";

/**
 * P0-M6 device registry.
 *
 * A device belongs to exactly one org and one user. Registering it from a browser session also
 * records a `device_sessions` binding so revoking the device can invalidate the sessions it was
 * paired with. Cross-tenant ids never resolve (the route turns `undefined` into 404).
 */
export type DevicePlatform = "desktop" | "mobile" | "web";
export type DeviceState = "active" | "revoked";

export interface DeviceRow {
  id: string;
  org_id: string;
  user_id: string;
  platform: DevicePlatform;
  name: string;
  push_token_ref: string | null;
  state: DeviceState;
  last_seen_at: number | null;
  created_at: number;
  revoked_at: number | null;
}

export interface DeviceSessionRow {
  id: string;
  org_id: string;
  device_id: string;
  session_id: string;
  created_at: number;
  revoked_at: number | null;
}

export interface CreateDeviceInput {
  orgId: string;
  userId: string;
  platform: DevicePlatform;
  name: string;
  /** Present for session-authenticated callers; bound so revoke can invalidate it. */
  sessionId?: string;
  now?: number;
}

export async function createDevice(ctx: AppContext, input: CreateDeviceInput): Promise<DeviceRow> {
  const id = randomId();
  const now = input.now ?? Date.now();
  return ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      await tx.run(
        `INSERT INTO devices
           (id, org_id, user_id, platform, name, push_token_ref, state, last_seen_at, created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, NULL, 'active', ?, ?, NULL)`,
        [id, input.orgId, input.userId, input.platform, input.name, now, now],
      );
      if (input.sessionId) {
        // Composite FK also protects this in PostgreSQL, but checking here keeps the failure a
        // stable 401 instead of a raw FK error if a stale cookie races a session revocation.
        const session = await tx.get<{ id: string }>(
          `SELECT id FROM sessions
            WHERE id = ? AND org_id = ? AND user_id = ? AND revoked_at IS NULL`,
          [input.sessionId, input.orgId, input.userId],
        );
        if (!session) {
          throw new ApiError({ code: "unauthorized", status: 401, message: "session is no longer available for device binding" });
        }
        await tx.run(
          `INSERT INTO device_sessions (id, org_id, device_id, session_id, created_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, NULL)`,
          [randomId(), input.orgId, id, input.sessionId, now],
        );
      }
      const row = await tx.get<DeviceRow>("SELECT * FROM devices WHERE org_id = ? AND id = ?", [input.orgId, id]);
      if (!row) throw new ApiError({ code: "internal_error", message: "device insert did not persist" });
      return row;
    },
    { userId: input.userId },
  );
}

export async function findDevice(ctx: AppContext, orgId: string, id: string): Promise<DeviceRow | undefined> {
  return (
    (await ctx.dbPort.get<DeviceRow>("SELECT * FROM devices WHERE org_id = ? AND id = ?", [orgId, id])) ?? undefined
  );
}

export async function listDevices(
  ctx: AppContext,
  input: {
    orgId: string;
    /** Limit to one owner; omitted means tenant scope (org_admin / auditor only). */
    userId?: string;
    state?: DeviceState;
    limit: number;
    offset: number;
  },
): Promise<{ rows: DeviceRow[]; nextOffset: number | null }> {
  const where = ["org_id = ?"];
  const params: unknown[] = [input.orgId];
  if (input.userId) {
    where.push("user_id = ?");
    params.push(input.userId);
  }
  if (input.state) {
    where.push("state = ?");
    params.push(input.state);
  }
  params.push(input.limit + 1, input.offset);
  const rows = await ctx.dbPort.all<DeviceRow>(
    `SELECT * FROM devices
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

export async function listDeviceSessions(
  ctx: AppContext,
  orgId: string,
  deviceId: string,
): Promise<DeviceSessionRow[]> {
  return ctx.dbPort.all<DeviceSessionRow>(
    `SELECT * FROM device_sessions
      WHERE org_id = ? AND device_id = ?
      ORDER BY created_at DESC, id DESC`,
    [orgId, deviceId],
  );
}

/**
 * Revoke a device and every still-active session bound to it.
 *
 * Idempotent: revoking an already-revoked device returns its current row with
 * `sessionsRevoked: 0`. The bound session update is limited to the caller's org and re-checks
 * `revoked_at IS NULL`, so both concurrent revokes and cross-tenant attempts are harmless.
 */
export async function revokeDevice(
  ctx: AppContext,
  input: { orgId: string; id: string; actorId: string; now?: number },
): Promise<{ device: DeviceRow; sessionsRevoked: number } | undefined> {
  const now = input.now ?? Date.now();
  return ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      const existing = await tx.get<DeviceRow>("SELECT * FROM devices WHERE org_id = ? AND id = ?", [
        input.orgId,
        input.id,
      ]);
      if (!existing) return undefined;

      await tx.run(
        `UPDATE devices
            SET state = 'revoked', revoked_at = COALESCE(revoked_at, ?)
          WHERE org_id = ? AND id = ?`,
        [now, input.orgId, input.id],
      );
      const bound = await tx.all<{ session_id: string }>(
        `SELECT session_id FROM device_sessions
          WHERE org_id = ? AND device_id = ? AND revoked_at IS NULL`,
        [input.orgId, input.id],
      );
      let sessionsRevoked = 0;
      if (bound.length > 0) {
        await tx.run(
          `UPDATE device_sessions SET revoked_at = ?
            WHERE org_id = ? AND device_id = ? AND revoked_at IS NULL`,
          [now, input.orgId, input.id],
        );
        const placeholders = bound.map(() => "?").join(",");
        const result = await tx.run(
          `UPDATE sessions SET revoked_at = ?
            WHERE org_id = ? AND revoked_at IS NULL AND id IN (${placeholders})`,
          [now, input.orgId, ...bound.map((row) => row.session_id)],
        );
        sessionsRevoked = result.changes;
      }
      const device = await tx.get<DeviceRow>("SELECT * FROM devices WHERE org_id = ? AND id = ?", [
        input.orgId,
        input.id,
      ]);
      if (!device) return undefined;
      return { device, sessionsRevoked };
    },
    { userId: input.actorId },
  );
}
