// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import { notFound } from "../lib/errors";
import { canonicalRole } from "../lib/permissions";
import {
  findNotification,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  notificationRef,
  type NotificationRow,
} from "../repositories/notifications";
import { auditFromRequest } from "../services/audit";
import { requirePermission } from "../services/authz";
import { currentRequestId, parseInput, requireAnyPrincipal, requireCsrf, requireSession } from "./shared";

function toIso(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function serializeNotification(row: NotificationRow, includeUserId: boolean) {
  return {
    id: row.id,
    ...(includeUserId ? { user_id: row.user_id } : {}),
    kind: row.kind,
    title: row.title,
    body: row.body,
    ref: notificationRef(row),
    read_at: toIso(row.read_at),
    created_at: toIso(row.created_at),
  };
}

/** Governance roles may read the tenant feed; every other role is limited to its own rows. */
function tenantNotificationScope(role: string | undefined): boolean {
  const canonical = canonicalRole(role ?? "");
  return canonical === "org_admin" || canonical === "auditor";
}

export function registerNotificationRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get("/api/v1/notifications", async (request) => {
    // Read-only feed accepts the device token (odc_) in addition to the session.
    const principal = await requireAnyPrincipal(ctx, request);
    await requirePermission(ctx, request, principal, "notify.read", { type: "notification" });
    const tenantScope = tenantNotificationScope(principal.role);
    const query = parseInput(
      z.object({
        unread: z.enum(["0", "1", "true", "false"]).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        offset: z.coerce.number().int().min(0).max(10_000).default(0),
      }),
      request.query ?? {},
      "query",
    );
    const unreadOnly = query.unread === "1" || query.unread === "true";
    const page = await listNotifications(ctx, {
      orgId: principal.orgId,
      userId: tenantScope ? undefined : principal.userId,
      unreadOnly,
      limit: query.limit ?? 20,
      offset: query.offset ?? 0,
    });
    return {
      items: page.rows.map((row) => serializeNotification(row, tenantScope)),
      next_offset: page.nextOffset,
      request_id: currentRequestId(request),
    };
  });

  // Static route first so `/read-all` can never be captured by the `:id` parameter route.
  app.post("/api/v1/notifications/read-all", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "notify.read", { type: "notification" });
    const now = Date.now();
    const updated = await markAllNotificationsRead(ctx, {
      orgId: principal.orgId,
      userId: principal.userId,
      now,
    });
    if (updated > 0) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "notification.read",
        resourceType: "notification",
        resourceId: null,
        outcome: "success",
        detail: { scope: "all", updated },
      });
    }
    return { updated, read_at: new Date(now).toISOString(), request_id: currentRequestId(request) };
  });

  app.post("/api/v1/notifications/:id/read", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "notify.read", { type: "notification" });
    const { id } = parseInput(z.object({ id: z.string().uuid() }), request.params, "params");
    const row = await findNotification(ctx, principal.orgId, id);
    // A notification is personal: other users in the same org get the same 404 as another tenant.
    if (!row || row.user_id !== principal.userId) throw notFound("notification not found");
    const result = await markNotificationRead(ctx, {
      orgId: principal.orgId,
      id,
      userId: principal.userId,
    });
    if (!result) throw notFound("notification not found");
    auditFromRequest(ctx, {
      request,
      principal,
      action: "notification.read",
      resourceType: "notification",
      resourceId: id,
      outcome: "success",
      detail: { changed: result.changed },
    });
    return serializeNotification(result.row, false);
  });
}
