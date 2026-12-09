// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import { notFound } from "../lib/errors";
import { canonicalRole } from "../lib/permissions";
import {
  createDevice,
  findDevice,
  listDevices,
  revokeDevice,
  type DeviceRow,
} from "../repositories/devices";
import { auditFromRequest } from "../services/audit";
import { requirePermission } from "../services/authz";
import { currentRequestId, parseInput, requireCsrf, requireSession } from "./shared";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function pairingCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const chars = Array.from(bytes, (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]!);
  return `OD-${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}

function toIso(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function serializeDevice(row: DeviceRow, includeUserId: boolean) {
  return {
    id: row.id,
    ...(includeUserId ? { org_id: row.org_id, user_id: row.user_id } : {}),
    platform: row.platform,
    name: row.name,
    state: row.state,
    last_seen_at: toIso(row.last_seen_at),
    created_at: toIso(row.created_at),
    revoked_at: toIso(row.revoked_at),
  };
}

/** Tenant-wide device reads are limited to the governance roles; everyone else sees self only. */
function tenantDeviceScope(role: string | undefined): boolean {
  const canonical = canonicalRole(role ?? "");
  return canonical === "org_admin" || canonical === "auditor";
}

export function registerDeviceRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.post("/api/v1/devices", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "device.register", { type: "device" });
    const body = parseInput(
      z.object({
        platform: z.enum(["desktop", "mobile", "web"]),
        name: z.string().min(1).max(120),
      }),
      request.body ?? {},
    );
    const device = await createDevice(ctx, {
      orgId: principal.orgId,
      userId: principal.userId,
      platform: body.platform,
      name: body.name,
      sessionId: principal.sessionId,
    });
    const code = pairingCode();
    const expiresAt = Date.now() + 10 * 60_000;
    if (ctx.env.NODE_ENV !== "production" || ctx.env.DEVICE_PAIRING_CODE_DEBUG) {
      request.log.info({ device_id: device.id, pairing_code: code }, "device pairing code issued");
    }
    auditFromRequest(ctx, {
      request,
      principal,
      action: "device.registered",
      resourceType: "device",
      resourceId: device.id,
      outcome: "success",
      detail: { platform: device.platform, name: device.name },
    });
    // The one-time code is returned for the device UI. Pairing exchange/claim is intentionally
    // outside P0-M6; only cloud-side registration, revoke and notification reads are in scope.
    return reply.code(201).send({
      device: serializeDevice(device, true),
      pairing_code: code,
      pairing_code_expires_at: new Date(expiresAt).toISOString(),
      request_id: currentRequestId(request),
    });
  });

  app.get("/api/v1/devices", async (request) => {
    const principal = await requireSession(ctx, request);
    const tenantScope = tenantDeviceScope(principal.role);
    if (!tenantScope) {
      await requirePermission(ctx, request, principal, "device.register", { type: "device" });
    }
    const query = parseInput(
      z.object({
        state: z.enum(["active", "revoked"]).optional(),
        user_id: z.string().uuid().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        offset: z.coerce.number().int().min(0).max(10_000).default(0),
      }),
      request.query ?? {},
      "query",
    );
    const page = await listDevices(ctx, {
      orgId: principal.orgId,
      userId: tenantScope ? query.user_id : principal.userId,
      state: query.state,
      limit: query.limit ?? 20,
      offset: query.offset ?? 0,
    });
    return {
      items: page.rows.map((row) => serializeDevice(row, tenantScope)),
      next_offset: page.nextOffset,
      request_id: currentRequestId(request),
    };
  });

  app.post("/api/v1/devices/:id/revoke", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(z.object({ id: z.string().uuid() }), request.params, "params");
    const device = await findDevice(ctx, principal.orgId, id);
    // Cross-tenant and unknown ids share the same 404 to avoid existence probing.
    if (!device) throw notFound("device not found");
    if (device.user_id !== principal.userId) {
      await requirePermission(ctx, request, principal, "device.manage", { type: "device", id });
    }
    const revoked = await revokeDevice(ctx, {
      orgId: principal.orgId,
      id,
      actorId: principal.userId,
    });
    if (!revoked) throw notFound("device not found");
    auditFromRequest(ctx, {
      request,
      principal,
      action: "device.revoked",
      resourceType: "device",
      resourceId: id,
      outcome: "success",
      detail: {
        platform: revoked.device.platform,
        owner_user_id: revoked.device.user_id,
        sessions_revoked: revoked.sessionsRevoked,
      },
    });
    return {
      device: serializeDevice(revoked.device, true),
      sessions_revoked: revoked.sessionsRevoked,
      request_id: currentRequestId(request),
    };
  });
}
