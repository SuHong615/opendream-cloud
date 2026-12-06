// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import type { Principal } from "../types";
import { randomId } from "../lib/crypto";
import { ApiError, conflict, forbidden, notFound } from "../lib/errors";
import { auditFromRequest } from "../services/audit";
import {
  cancelWorkspaceDestroy,
  createMockVirtualKey,
  ensureOwnedWorkspace,
  findWorkspace,
  findWorkspaceInOrg,
  insertWorkspaceRow,
  isWorkspaceTeamMember,
  listWorkspacesForPrincipal,
  resolveAttributedTeamId,
  serializeWorkspace,
  requestWorkspaceDestroy,
  serializeWorkspaceForRole,
  transition,
  updateWorkspaceSettings,
  workspaceEvents,
  workspaceMaxReached,
  type CreateWorkspaceInput,
  type WorkspaceRow,
} from "../services/workspaces";
import { issueWorkspaceTicket } from "../services/tickets";
import { hasActiveWorkspaceEntitlement } from "../repositories/workspace-entitlements";
import { requirePermission } from "../services/authz";
import { canonicalRole } from "../lib/permissions";
import { currentRequestId, parseInput, requireCsrf, requireSession } from "./shared";

const createWorkspaceSchema = z.object({
  display_name: z.string().min(1).max(64),
  model_default: z.string().max(160).optional(),
  storage_size: z.string().max(16).optional(),
  template: z.string().max(64).optional(),
  team_id: z.string().uuid().optional(),
});

const updateWorkspaceSchema = z.object({
  display_name: z.string().min(1).max(64).optional(),
  model_default: z.string().max(160).nullish(),
});

const destroySchema = z.object({
  confirm_name: z.string().min(1).max(64),
  acknowledge_data_loss: z.literal(true),
  keep_snapshot: z.boolean().optional().default(true),
});

function cooldownMs(ctx: AppContext): number {
  return ctx.env.DESTROY_COOLDOWN_MS ?? ctx.env.DESTROY_COOLDOWN_MIN * 60_000;
}

/**
 * P0-M4a gate: personal workspace creation and start require an active entitlement for the
 * workspace's attributed team. Reading and stopping an existing workspace remain available after
 * revocation; M4b owns strict data-plane isolation.
 */
async function requireActiveWorkspaceEntitlement(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  teamId: string | null,
): Promise<void> {
  if (teamId && (await hasActiveWorkspaceEntitlement(ctx.dbPort, principal.orgId, principal.userId, teamId))) {
    return;
  }
  auditFromRequest(ctx, {
    request,
    principal,
    action: "authz.denied",
    resourceType: "workspace_entitlement",
    resourceId: null,
    outcome: "denied",
    detail: { reason: "entitlement_required", team_id: teamId, role: principal.role },
  });
  throw new ApiError({
    code: "forbidden",
    reason: "entitlement_required",
    message: "an active workspace entitlement is required; apply for one first",
    details: { apply_endpoint: "/api/v1/workspace-entitlements" },
  });
}

type WorkspaceAction = "read" | "read_content" | "edit" | "delete" | "lifecycle" | "access";

const WORKSPACE_ACTION_PERMISSIONS: Record<
  "read" | "read_content" | "edit" | "delete",
  { owner: string; any: string }
> = {
  read: { owner: "workspace.read.self", any: "workspace.read.any" },
  read_content: { owner: "workspace.read.self", any: "workspace.read.any" },
  edit: { owner: "workspace.edit.self", any: "workspace.edit.any" },
  delete: { owner: "workspace.delete.self", any: "workspace.delete.other" },
};

function denyWorkspaceAccess(
  ctx: AppContext,
  request: Parameters<typeof requireSession>[1],
  principal: Principal,
  workspaceId: string,
  role: string,
  reason: string,
): never {
  auditFromRequest(ctx, {
    request,
    principal,
    action: "authz.denied",
    resourceType: "workspace",
    resourceId: workspaceId,
    outcome: "denied",
    detail: { role, reason },
  });
  throw forbidden(
    reason === "auditor_metadata_only"
      ? "auditors may only read workspace metadata"
      : reason === "workspace_owner_required"
        ? "workspace owner required"
        : "workspace team membership required",
    { reason },
  );
}

/**
 * Workspace access matrix:
 *  - org_admin: tenant-wide, still gated by the endpoint permission.
 *  - viewer/builder: own workspace only.
 *  - team_admin/operator: own team (`team_members`) only, still gated by permission.
 *  - auditor: metadata-only reads; content, mutations and access tickets are denied.
 * Cross-tenant ids stay 404; same-tenant denials stay 403 and are audited.
 */
async function requireWorkspaceAccess(
  ctx: AppContext,
  request: Parameters<typeof requireSession>[1],
  principal: Principal,
  workspaceId: string,
  action: WorkspaceAction,
): Promise<WorkspaceRow> {
  const row = await findWorkspaceInOrg(ctx.dbPort, workspaceId, principal.orgId);
  if (!row) throw notFound("workspace not found", "workspace_not_found");
  const role = canonicalRole(principal.role) ?? "viewer";
  const isOwner = row.owner_user_id === principal.userId;

  // Auditors see organization-wide metadata, never workspace content.
  if (role === "auditor") {
    if (action === "read") return row;
    denyWorkspaceAccess(ctx, request, principal, workspaceId, role, "auditor_metadata_only");
  }

  let permission: string;
  if (role === "org_admin") {
    permission =
      action === "read" || action === "read_content"
        ? "workspace.read.any"
        : action === "edit"
          ? "workspace.edit.any"
          : action === "delete"
            ? "workspace.delete.other"
            : "workspace.lifecycle";
  } else if (action === "lifecycle" || action === "access") {
    permission = action === "lifecycle" ? "workspace.lifecycle" : "workspace.access";
    if (!isOwner) {
      if (role === "viewer" || role === "builder") {
        denyWorkspaceAccess(ctx, request, principal, workspaceId, role, "workspace_owner_required");
      }
      if (!(await isWorkspaceTeamMember(ctx.dbPort, row, principal.userId))) {
        denyWorkspaceAccess(ctx, request, principal, workspaceId, role, "team_membership_required");
      }
    }
  } else {
    const map = WORKSPACE_ACTION_PERMISSIONS[action];
    if (isOwner) {
      permission = map.owner;
    } else {
      if (role === "viewer" || role === "builder") {
        denyWorkspaceAccess(ctx, request, principal, workspaceId, role, "workspace_owner_required");
      }
      if (!(await isWorkspaceTeamMember(ctx.dbPort, row, principal.userId))) {
        denyWorkspaceAccess(ctx, request, principal, workspaceId, role, "team_membership_required");
      }
      permission = map.any;
    }
  }
  await requirePermission(ctx, request, principal, permission, { type: "workspace", id: workspaceId });
  return row;
}

async function createWorkspace(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  input: CreateWorkspaceInput,
  options: { idempotent?: boolean } = {},
): Promise<WorkspaceRow> {
  const attribution = await resolveAttributedTeamId(ctx.dbPort, {
    orgId: principal.orgId,
    userId: principal.userId,
    requestedTeamId: input.team_id,
  });
  // Entitlement and quota are independent gates. Check entitlement first so an employee who
  // has no grant receives the actionable apply path even when the tenant workspace cap is full.
  await requireActiveWorkspaceEntitlement(ctx, request, principal, attribution.teamId);
  if (await workspaceMaxReached(ctx.dbPort, principal)) {
    // Concurrent ensure/creation: the winner's row appears between the caller's pre-check and
    // this insert. `ensure` returns it (idempotent); an explicit create still reports quota.
    if (options.idempotent) {
      const existing = await ensureOwnedWorkspace(ctx.dbPort, principal);
      if (existing) return existing;
    }
    throw conflict("workspace limit reached", "ws_quota_exceeded");
  }
  const now = Date.now();
  const id = randomId();
  const host = ctx.env.LOCAL_WORKSPACE_HOST || `w-${id.slice(0, 8)}.${ctx.env.WORKSPACE_HOST_SUFFIX}`;
  try {
    await insertWorkspaceRow(ctx.dbPort, {
      id,
      orgId: principal.orgId,
      ownerUserId: principal.userId,
      teamId: attribution.teamId,
      displayName: input.display_name,
      host,
      modelDefault: input.model_default,
      storageSize: input.storage_size,
      now,
    });
  } catch (error) {
    // Concurrent ensure/create: return the existing row if a unique conflict wins.
    const existing = await ensureOwnedWorkspace(ctx.dbPort, principal);
    if (existing) return existing;
    throw error;
  }
  // Mock LiteLLM key: same DB port as the workspace row so PostgreSQL stays authoritative.
  await createMockVirtualKey(ctx.dbPort, id, principal.orgId, principal);
  ctx.provisioner.ensure(id);
  const row = await findWorkspace(ctx.dbPort, id);
  if (!row) throw notFound("workspace not found");
  return row;
}

export function registerWorkspaceRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get("/api/v1/workspaces", async (request) => {
    const principal = await requireSession(ctx, request);
    const query = parseInput(
      z.object({ state: z.string().optional(), cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(100).optional() }),
      request.query ?? {},
      "query",
    );
    const states = query.state ? query.state.split(",").filter(Boolean) : [];
    const role = canonicalRole(principal.role) ?? "viewer";
    const rows = (await listWorkspacesForPrincipal(ctx.dbPort, principal)).filter(
      (row) => states.length === 0 || states.includes(row.state),
    );
    return {
      items: rows.map((row) => serializeWorkspaceForRole(ctx.env, row, role)),
      next_cursor: null,
      request_id: currentRequestId(request),
    };
  });

  app.post("/api/v1/workspaces", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "workspace.create", { type: "workspace" });
    const body = parseInput(createWorkspaceSchema, request.body ?? {});
    const row = await createWorkspace(ctx, request, principal, body);
    auditFromRequest(ctx, {
      request,
      principal,
      action: "workspace.create",
      resourceType: "workspace",
      resourceId: row.id,
      outcome: "success",
      detail: { display_name: row.display_name, team_id: row.team_id },
    });
    return reply.code(202).send(serializeWorkspace(ctx.env, row));
  });

  app.post("/api/v1/workspaces/me/ensure", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "workspace.create", { type: "workspace" });
    const existing = await ensureOwnedWorkspace(ctx.dbPort, principal);
    if (!existing) {
      const row = await createWorkspace(ctx, request, principal, { display_name: "我的工作区" }, { idempotent: true });
      auditFromRequest(ctx, {
        request,
        principal,
        action: "workspace.ensure",
        resourceType: "workspace",
        resourceId: row.id,
        outcome: "success",
        detail: { created: true },
      });
      return reply.code(202).send(serializeWorkspace(ctx.env, row));
    }
    if (existing.state === "stopped") {
      await requireActiveWorkspaceEntitlement(ctx, request, principal, existing.team_id);
      ctx.provisioner.start(existing.id);
      const row = await findWorkspace(ctx.dbPort, existing.id) ?? existing;
      return reply.code(202).send(serializeWorkspace(ctx.env, row));
    }
    if (existing.state === "provisioning" || existing.state === "starting") {
      return reply.code(202).send(serializeWorkspace(ctx.env, existing));
    }
    if (existing.state === "deleting" || existing.state === "deleted") {
      throw conflict("workspace is being deleted", "workspace_not_ready");
    }
    return reply.code(200).send(serializeWorkspace(ctx.env, existing));
  });

  app.get("/api/v1/workspaces/:workspaceId", async (request) => {
    const principal = await requireSession(ctx, request);
    const params = parseInput(z.object({ workspaceId: z.string().uuid() }), request.params, "params");
    const workspace = await requireWorkspaceAccess(ctx, request, principal, params.workspaceId, "read");
    return serializeWorkspaceForRole(ctx.env, workspace, canonicalRole(principal.role) ?? "viewer");
  });

  app.patch("/api/v1/workspaces/:workspaceId", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const params = parseInput(z.object({ workspaceId: z.string().uuid() }), request.params, "params");
    const body = parseInput(updateWorkspaceSchema, request.body ?? {});
    await requireWorkspaceAccess(ctx, request, principal, params.workspaceId, "edit");
    const row = await updateWorkspaceSettings(ctx.dbPort, params.workspaceId, {
      displayName: body.display_name,
      modelDefault: body.model_default,
    });
    return serializeWorkspace(ctx.env, row);
  });

  app.post("/api/v1/workspaces/:workspaceId/start", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const params = parseInput(z.object({ workspaceId: z.string().uuid() }), request.params, "params");
    const workspace = await requireWorkspaceAccess(ctx, request, principal, params.workspaceId, "lifecycle");
    // Every start attempt is gated, including an idempotent start of an already-running
    // workspace: revocation must immediately close this launch/ensure path while GET and stop stay open.
    await requireActiveWorkspaceEntitlement(ctx, request, principal, workspace.team_id);
    if (workspace.state === "stopped" || workspace.state === "error") {
      ctx.provisioner.start(workspace.id);
    } else if (workspace.state !== "starting" && workspace.state !== "ready" && workspace.state !== "idle") {
      throw conflict(`cannot start from ${workspace.state}`, "workspace_not_ready");
    }
    const row = await findWorkspace(ctx.dbPort, workspace.id) ?? workspace;
    return reply.code(202).send(serializeWorkspace(ctx.env, row));
  });

  app.post("/api/v1/workspaces/:workspaceId/stop", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const params = parseInput(z.object({ workspaceId: z.string().uuid() }), request.params, "params");
    const workspace = await requireWorkspaceAccess(ctx, request, principal, params.workspaceId, "lifecycle");
    if (workspace.state === "ready" || workspace.state === "idle") {
      ctx.provisioner.stop(workspace.id);
    } else if (workspace.state !== "stopping" && workspace.state !== "stopped") {
      throw conflict(`cannot stop from ${workspace.state}`, "workspace_not_ready");
    }
    const row = await findWorkspace(ctx.dbPort, workspace.id) ?? workspace;
    return reply.code(202).send(serializeWorkspace(ctx.env, row));
  });

  app.post("/api/v1/workspaces/:workspaceId/destroy", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const params = parseInput(z.object({ workspaceId: z.string().uuid() }), request.params, "params");
    const body = parseInput(destroySchema, request.body ?? {});
    const workspace = await requireWorkspaceAccess(ctx, request, principal, params.workspaceId, "delete");
    if (workspace.display_name !== body.confirm_name.trim()) {
      throw new ApiError({
        code: "validation_failed",
        message: "confirm_name does not match workspace display_name",
        details: { field: "confirm_name" },
      });
    }
    if (workspace.state === "deleting" || workspace.state === "deleted") {
      throw conflict("workspace already deleting", "workspace_destroy_cooldown");
    }
    const now = Date.now();
    const scheduledAt = workspace.destroy_scheduled_at ?? now + cooldownMs(ctx);
    await requestWorkspaceDestroy(ctx.dbPort, workspace, principal.userId, scheduledAt, now);
    ctx.provisioner.destroy(workspace.id, scheduledAt);
    auditFromRequest(ctx, {
      request,
      principal,
      action: "workspace.destroy.request",
      resourceType: "workspace",
      resourceId: workspace.id,
      outcome: "success",
      detail: { scheduled_at: new Date(scheduledAt).toISOString(), keep_snapshot: body.keep_snapshot },
    });
    const row = await findWorkspace(ctx.dbPort, workspace.id) ?? workspace;
    return reply.code(202).send(serializeWorkspace(ctx.env, row));
  });

  app.post("/api/v1/workspaces/:workspaceId/destroy/cancel", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const params = parseInput(z.object({ workspaceId: z.string().uuid() }), request.params, "params");
    const workspace = await requireWorkspaceAccess(ctx, request, principal, params.workspaceId, "lifecycle");
    if (workspace.destroy_scheduled_at === null || workspace.state === "deleting" || workspace.state === "deleted") {
      throw conflict("no active destroy request", "workspace_destroy_cooldown");
    }
    ctx.provisioner.cancelDestroy(workspace.id);
    await cancelWorkspaceDestroy(ctx.dbPort, workspace, principal.userId);
    auditFromRequest(ctx, {
      request,
      principal,
      action: "workspace.destroy.cancel",
      resourceType: "workspace",
      resourceId: workspace.id,
      outcome: "success",
      detail: {},
    });
    const row = await findWorkspace(ctx.dbPort, workspace.id) ?? workspace;
    return serializeWorkspace(ctx.env, row);
  });

  app.post("/api/v1/workspaces/:workspaceId/access-ticket", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const params = parseInput(z.object({ workspaceId: z.string().uuid() }), request.params, "params");
    const workspace = await requireWorkspaceAccess(ctx, request, principal, params.workspaceId, "access");
    if (workspace.state !== "ready" && workspace.state !== "idle") {
      throw conflict("workspace is not ready", "workspace_not_ready");
    }
    const ticket = issueWorkspaceTicket(ctx.env, principal, workspace.id);
    const baseUrl = `${ctx.env.WORKSPACE_URL_SCHEME}://${workspace.host}/`;
    auditFromRequest(ctx, {
      request,
      principal,
      action: "workspace.access_ticket.issue",
      resourceType: "workspace",
      resourceId: workspace.id,
      outcome: "success",
      detail: { jti: ticket.claims.jti, expires_in: ticket.expiresIn },
    });
    return {
      workspace_id: workspace.id,
      url: `${baseUrl}?__ticket=${encodeURIComponent(ticket.token)}`,
      base_url: baseUrl,
      ticket: ticket.token,
      expires_in: ticket.expiresIn,
      mode: "redirect" as const,
    };
  });

  app.get("/api/v1/workspaces/:workspaceId/events", async (request) => {
    const principal = await requireSession(ctx, request);
    const params = parseInput(z.object({ workspaceId: z.string().uuid() }), request.params, "params");
    await requireWorkspaceAccess(ctx, request, principal, params.workspaceId, "read_content");
    return { items: await workspaceEvents(ctx.dbPort, params.workspaceId), next_cursor: null };
  });

  // MVP compatibility endpoint.
  app.get("/api/v1/workspaces/me", async (request) => {
    const principal = await requireSession(ctx, request);
    const workspace = await ensureOwnedWorkspace(ctx.dbPort, principal);
    if (!workspace) throw notFound("workspace not found", "workspace_not_found");
    return serializeWorkspace(ctx.env, workspace);
  });
}

/** 供 app.ts 的 MockProvisioner hooks 使用（从列表状态迁移到目标态）。 */
export async function mockHookTransition(
  ctx: AppContext,
  workspaceId: string,
  from: Parameters<typeof transition>[2],
  to: Parameters<typeof transition>[3],
  opts?: { reason?: string; type?: string },
): Promise<void> {
  try {
    await transition(ctx.dbPort, workspaceId, from, to, { actorType: "system", reason: opts?.reason, type: opts?.type });
  } catch {
    // 并发/重试导致的非法迁移：Mock 忽略，真实 Operator 会 reconcile
  }
}

export function workspaceSnapshot(ctx: AppContext, workspace: WorkspaceRow) {
  return serializeWorkspace(ctx.env, workspace);
}
