// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import type { Principal } from "../types";
import { ApiError, conflict, forbidden, notFound } from "../lib/errors";
import { canonicalRole } from "../lib/permissions";
import {
  checkAlwaysOnQuota,
  decideWorkspaceEntitlement,
  findLatestWorkspaceEntitlement,
  findNonRevokedWorkspaceEntitlement,
  findWorkspaceEntitlement,
  insertWorkspaceEntitlement,
  listWorkspaceEntitlements,
  revokeWorkspaceEntitlement,
  updateAlwaysOn,
  withdrawWorkspaceEntitlement,
  type WorkspaceEntitlementWithTeam,
} from "../repositories/workspace-entitlements";
import {
  findTeam,
  isTeamAdmin,
  isTeamMember,
  listAdminTeamIds,
  listTeamsForUser,
} from "../repositories/teams";
import { auditFromRequest } from "../services/audit";
import { requirePermission } from "../services/authz";
import { currentRequestId, parseInput, requireCsrf, requireSession } from "./shared";

const entitlementIdParams = z.object({ id: z.string().uuid() });

function serializeEntitlement(row: WorkspaceEntitlementWithTeam) {
  const toIso = (value: number | null) => (value === null ? null : new Date(value).toISOString());
  return {
    id: row.id,
    org_id: row.org_id,
    user_id: row.user_id,
    team_id: row.team_id,
    team_name: row.team_name,
    state: row.state,
    always_on: Boolean(row.always_on),
    requested_at: toIso(row.requested_at),
    decided_at: toIso(row.decided_at),
    decided_by: row.decided_by,
    revoked_at: toIso(row.revoked_at),
    revoke_reason: row.revoke_reason,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

function auditTeamScopeDenied(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  row: WorkspaceEntitlementWithTeam,
): never {
  auditFromRequest(ctx, {
    request,
    principal,
    action: "authz.denied",
    resourceType: "workspace_entitlement",
    resourceId: row.id,
    outcome: "denied",
    detail: { role: principal.role, reason: "team_scope", team_id: row.team_id },
  });
  throw forbidden("team_admin of this team required", { reason: "team_scope" });
}

async function requireEntitlementByOrg(
  ctx: AppContext,
  orgId: string,
  id: string,
): Promise<WorkspaceEntitlementWithTeam> {
  const row = await findWorkspaceEntitlement(ctx, orgId, id);
  if (!row) throw notFound("workspace entitlement not found");
  return row;
}

async function requireTeamScopedWrite(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  row: WorkspaceEntitlementWithTeam,
  permission: "workspace.entitlement.approve" | "workspace.entitlement.revoke",
): Promise<void> {
  await requirePermission(ctx, request, principal, permission, {
    type: "workspace_entitlement",
    id: row.id,
  });
  const role = canonicalRole(principal.role);
  if (role === "team_admin" && !(await isTeamAdmin(ctx, principal.orgId, row.team_id, principal.userId))) {
    auditTeamScopeDenied(ctx, request, principal, row);
  }
}

async function resolveApplicationTeam(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  requestedTeamId?: string,
): Promise<string> {
  if (requestedTeamId) {
    const team = await findTeam(ctx, principal.orgId, requestedTeamId);
    if (!team) throw notFound("team not found");
    if (!(await isTeamMember(ctx, principal.orgId, requestedTeamId, principal.userId))) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "authz.denied",
        resourceType: "team",
        resourceId: requestedTeamId,
        outcome: "denied",
        detail: { reason: "team_membership_required", role: principal.role },
      });
      throw forbidden("team membership required", { reason: "team_membership_required" });
    }
    return team.id;
  }
  const teams = await listTeamsForUser(ctx, principal.orgId, principal.userId);
  const team = teams.find((candidate) => Boolean(candidate.is_default)) ?? teams[0];
  if (!team) throw conflict("workspace and usage records require a team", "workspace_not_ready");
  return team.id;
}

export function registerWorkspaceEntitlementRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get("/api/v1/workspace-entitlements", async (request) => {
    const principal = await requireSession(ctx, request);
    const query = parseInput(
      z.object({
        state: z.enum(["pending", "active", "revoked"]).optional(),
        team_id: z.string().uuid().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        offset: z.coerce.number().int().min(0).default(0),
      }),
      request.query ?? {},
      "query",
    );
    const role = canonicalRole(principal.role);
    await requirePermission(ctx, request, principal, "workspace.entitlement.read", { type: "workspace_entitlement" });
    let adminTeamIds: string[] | undefined;
    if (role === "team_admin") {
      adminTeamIds = await listAdminTeamIds(ctx, principal.orgId, principal.userId);
    }
    if (query.team_id) {
      const team = await findTeam(ctx, principal.orgId, query.team_id);
      if (!team) throw notFound("team not found");
      if (role === "team_admin" && !adminTeamIds!.includes(query.team_id)) {
        auditFromRequest(ctx, {
          request,
          principal,
          action: "authz.denied",
          resourceType: "team",
          resourceId: query.team_id,
          outcome: "denied",
          detail: { reason: "team_scope", role: principal.role },
        });
        throw forbidden("team_admin of this team required", { reason: "team_scope" });
      }
    }

    const page = await listWorkspaceEntitlements(ctx, {
      orgId: principal.orgId,
      state: query.state,
      teamId: query.team_id,
      ...(role === "team_admin" && !query.team_id ? { teamIds: adminTeamIds } : {}),
      limit: query.limit ?? 20,
      offset: query.offset ?? 0,
    });
    return {
      items: page.rows.map(serializeEntitlement),
      next_offset: page.nextOffset,
      request_id: currentRequestId(request),
    };
  });

  app.get("/api/v1/workspace-entitlements/me", async (request) => {
    const principal = await requireSession(ctx, request);
    const role = canonicalRole(principal.role);
    await requirePermission(
      ctx,
      request,
      principal,
      role === "builder" ? "workspace.entitlement.read.self" : "workspace.entitlement.read",
      { type: "workspace_entitlement" },
    );
    const row = await findLatestWorkspaceEntitlement(ctx, principal.orgId, principal.userId);
    if (!row) throw notFound("workspace entitlement not found");
    return serializeEntitlement(row);
  });

  app.post("/api/v1/workspace-entitlements", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "workspace.entitlement.apply", {
      type: "workspace_entitlement",
    });
    const body = parseInput(z.object({ team_id: z.string().uuid().optional() }), request.body ?? {});
    const teamId = await resolveApplicationTeam(ctx, request, principal, body.team_id);
    if (await findNonRevokedWorkspaceEntitlement(ctx, principal.orgId, principal.userId)) {
      throw conflict("workspace entitlement already exists", "workspace_not_ready");
    }
    const row = await insertWorkspaceEntitlement(ctx, {
      orgId: principal.orgId,
      userId: principal.userId,
      teamId,
      now: Date.now(),
    });
    if (!row) throw conflict("workspace entitlement already exists", "workspace_not_ready");
    auditFromRequest(ctx, {
      request,
      principal,
      action: "workspace_entitlement.requested",
      resourceType: "workspace_entitlement",
      resourceId: row.id,
      outcome: "success",
      detail: { team_id: row.team_id },
    });
    return reply.code(201).send(serializeEntitlement(row));
  });

  app.post("/api/v1/workspace-entitlements/:id/approve", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(entitlementIdParams, request.params, "params");
    const row = await requireEntitlementByOrg(ctx, principal.orgId, id);
    await requireTeamScopedWrite(ctx, request, principal, row, "workspace.entitlement.approve");
    if (row.state !== "pending") throw conflict("only pending entitlements can be approved", "workspace_not_ready");
    if (row.user_id === principal.userId) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "authz.denied",
        resourceType: "workspace_entitlement",
        resourceId: id,
        outcome: "denied",
        detail: { reason: "self_approval_forbidden", team_id: row.team_id },
      });
      throw forbidden("cannot approve your own workspace entitlement", { reason: "self_approval_forbidden" });
    }
    const updated = await decideWorkspaceEntitlement(ctx, {
      orgId: principal.orgId,
      id,
      state: "active",
      actorId: principal.userId,
      now: Date.now(),
    });
    if (!updated) throw conflict("workspace entitlement state changed", "workspace_not_ready");
    auditFromRequest(ctx, {
      request,
      principal,
      action: "workspace_entitlement.approved",
      resourceType: "workspace_entitlement",
      resourceId: id,
      outcome: "success",
      detail: { team_id: updated.team_id, user_id: updated.user_id },
    });
    return serializeEntitlement(updated);
  });

  app.post("/api/v1/workspace-entitlements/:id/reject", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(entitlementIdParams, request.params, "params");
    const body = parseInput(z.object({ reason: z.string().min(1).max(500).optional() }), request.body ?? {});
    const row = await requireEntitlementByOrg(ctx, principal.orgId, id);
    await requireTeamScopedWrite(ctx, request, principal, row, "workspace.entitlement.approve");
    if (row.state !== "pending") throw conflict("only pending entitlements can be rejected", "workspace_not_ready");
    const reason = body.reason ?? "rejected";
    const updated = await decideWorkspaceEntitlement(ctx, {
      orgId: principal.orgId,
      id,
      state: "revoked",
      actorId: principal.userId,
      reason,
      now: Date.now(),
    });
    if (!updated) throw conflict("workspace entitlement state changed", "workspace_not_ready");
    auditFromRequest(ctx, {
      request,
      principal,
      action: "workspace_entitlement.rejected",
      resourceType: "workspace_entitlement",
      resourceId: id,
      outcome: "success",
      detail: { team_id: updated.team_id, user_id: updated.user_id, reason },
    });
    return serializeEntitlement(updated);
  });

  app.post("/api/v1/workspace-entitlements/:id/revoke", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(entitlementIdParams, request.params, "params");
    const body = parseInput(z.object({ reason: z.string().min(1).max(500) }), request.body ?? {});
    const row = await requireEntitlementByOrg(ctx, principal.orgId, id);
    await requireTeamScopedWrite(ctx, request, principal, row, "workspace.entitlement.revoke");
    if (row.state === "revoked") throw conflict("workspace entitlement is already revoked", "workspace_not_ready");
    const updated = await revokeWorkspaceEntitlement(ctx, {
      orgId: principal.orgId,
      id,
      actorId: principal.userId,
      reason: body.reason,
      now: Date.now(),
    });
    if (!updated) throw conflict("workspace entitlement state changed", "workspace_not_ready");
    auditFromRequest(ctx, {
      request,
      principal,
      action: "workspace_entitlement.revoked",
      resourceType: "workspace_entitlement",
      resourceId: id,
      outcome: "success",
      detail: { team_id: updated.team_id, user_id: updated.user_id, reason: body.reason },
    });
    return serializeEntitlement(updated);
  });

  app.delete("/api/v1/workspace-entitlements/:id", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(entitlementIdParams, request.params, "params");
    const row = await requireEntitlementByOrg(ctx, principal.orgId, id);
    await requirePermission(ctx, request, principal, "workspace.entitlement.apply", {
      type: "workspace_entitlement",
      id,
    });
    if (row.user_id !== principal.userId) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "authz.denied",
        resourceType: "workspace_entitlement",
        resourceId: id,
        outcome: "denied",
        detail: { reason: "applicant_required" },
      });
      throw forbidden("only the applicant may withdraw this entitlement", { reason: "applicant_required" });
    }
    if (row.state !== "pending") throw conflict("only pending entitlements can be withdrawn", "workspace_not_ready");
    if (!(await withdrawWorkspaceEntitlement(ctx, { orgId: principal.orgId, id, userId: principal.userId, now: Date.now() }))) {
      throw conflict("workspace entitlement state changed", "workspace_not_ready");
    }
    auditFromRequest(ctx, {
      request,
      principal,
      action: "workspace_entitlement.withdrawn",
      resourceType: "workspace_entitlement",
      resourceId: id,
      outcome: "success",
      detail: { team_id: row.team_id },
    });
    return reply.code(204).send();
  });

  app.patch("/api/v1/workspace-entitlements/:id", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(entitlementIdParams, request.params, "params");
    const body = parseInput(z.object({ always_on: z.boolean() }), request.body ?? {});
    const row = await requireEntitlementByOrg(ctx, principal.orgId, id);
    await requirePermission(ctx, request, principal, "workspace.entitlement.always_on", {
      type: "workspace_entitlement",
      id,
    });
    if (row.state !== "active") throw conflict("always_on requires an active entitlement", "workspace_not_ready");
    if (body.always_on) {
      const problem = await checkAlwaysOnQuota(ctx, principal.orgId, row.team_id);
      if (problem) {
        throw new ApiError({
          code: "conflict",
          message: problem.message,
          reason: "ws_quota_exceeded",
          details: problem.details,
        });
      }
    }
    const updated = await updateAlwaysOn(ctx, { orgId: principal.orgId, id, alwaysOn: body.always_on, now: Date.now() });
    if (!updated) throw conflict("workspace entitlement state changed", "workspace_not_ready");
    auditFromRequest(ctx, {
      request,
      principal,
      action: "workspace_entitlement.always_on.updated",
      resourceType: "workspace_entitlement",
      resourceId: id,
      outcome: "success",
      detail: { always_on: body.always_on, team_id: updated.team_id, user_id: updated.user_id },
    });
    return serializeEntitlement(updated);
  });
}
