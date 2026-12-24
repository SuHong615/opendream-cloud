// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import { conflict, forbidden, notFound } from "../lib/errors";
import { jsonObject } from "../lib/json";
import { canonicalRole } from "../lib/permissions";
import { decideAppEntitlement, findAppEntitlement, type AppEntitlementWithNames } from "../repositories/app-entitlements";
import {
  decideMcpInvocationApproval,
  findMcpInvocationApproval,
  listPendingApprovals,
  type ApprovalItem,
  type ApprovalScope,
  type McpApprovalRow,
} from "../repositories/approvals";
import { isTeamAdmin, listAdminTeamIds } from "../repositories/teams";
import { auditFromRequest } from "../services/audit";
import { requirePermission } from "../services/authz";
import type { Principal } from "../types";
import { currentRequestId, parseInput, requireAnyPrincipal, requireCsrf, requireSession } from "./shared";

function toIso(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function serializeApproval(item: ApprovalItem) {
  return {
    id: item.id,
    source: item.source,
    title: item.title,
    status: "pending",
    requested_by: item.requested_by,
    team_id: item.team_id,
    resource: {
      type: item.source,
      id: item.resource_id,
      name: item.resource_name,
    },
    action_endpoint: item.action_endpoint,
    metadata: item.metadata,
    created_at: toIso(item.created_at),
    expires_at: toIso(item.expires_at),
  };
}

/**
 * Approval visibility mirrors the resource ACL rather than inventing a new hierarchy:
 *   - org_admin / auditor: tenant scope;
 *   - team_admin: the teams they administer (plus their own requests);
 *   - everyone else with `approval.read`: their own requests only.
 */
async function resolveScope(ctx: AppContext, principal: { orgId: string; userId: string; role: string }): Promise<ApprovalScope> {
  const role = canonicalRole(principal.role);
  if (role === "org_admin" || role === "auditor") return { kind: "org" };
  if (role === "team_admin") {
    return {
      kind: "teams",
      userId: principal.userId,
      teamIds: await listAdminTeamIds(ctx, principal.orgId, principal.userId),
    };
  }
  return { kind: "own", userId: principal.userId };
}

/**
 * Decision scope is stricter than read scope: org admins decide across the tenant and team admins
 * decide only in teams they administer. A requester can never decide their own approval.
 */
async function requireDecisionScope(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  input: { teamId: string | null; resourceType: "app_entitlement" | "approval"; resourceId: string },
): Promise<void> {
  const role = canonicalRole(principal.role);
  if (role === "org_admin") return;
  if (role === "team_admin" && input.teamId && (await isTeamAdmin(ctx, principal.orgId, input.teamId, principal.userId))) {
    return;
  }
  auditFromRequest(ctx, {
    request,
    principal,
    action: "authz.denied",
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    outcome: "denied",
    detail: { reason: "team_scope", team_id: input.teamId, role: principal.role },
  });
  throw forbidden("approval decision is outside your decision scope", { reason: "team_scope" });
}

function denySelfDecision(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  input: { source: "app_entitlement" | "mcp_tool"; id: string; teamId: string | null; requesterId: string },
): never {
  auditFromRequest(ctx, {
    request,
    principal,
    action: "authz.denied",
    resourceType: input.source,
    resourceId: input.id,
    outcome: "denied",
    detail: { reason: "applicant_cannot_decide", team_id: input.teamId, user_id: input.requesterId },
  });
  throw forbidden("the applicant cannot decide their own approval", { reason: "applicant_cannot_decide" });
}

function serializeAppEntitlementDecision(row: AppEntitlementWithNames, changed: boolean, requestId: string) {
  return {
    id: row.id,
    source: "app_entitlement" as const,
    status: row.state,
    changed,
    requested_by: row.user_id,
    team_id: row.team_id,
    resource: { type: "app_entitlement", id: row.app_id, name: row.app_name },
    decided_by: row.decided_by,
    decided_at: toIso(row.decided_at),
    comment: row.revoke_reason,
    request_id: requestId,
  };
}

function serializeMcpDecision(row: McpApprovalRow, changed: boolean, requestId: string) {
  const metadata = jsonObject(row.metadata);
  const toolName = typeof metadata.tool_name === "string" ? metadata.tool_name : row.subject_id;
  return {
    id: row.id,
    source: "mcp_tool" as const,
    status: row.status,
    changed,
    requested_by: row.requested_by,
    team_id: row.team_id,
    resource: { type: "mcp_tool", id: row.subject_id, name: toolName },
    decided_by: row.decided_by,
    decided_at: toIso(row.decided_at),
    comment: row.comment,
    request_id: requestId,
  };
}

export function registerApprovalRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get("/api/v1/approvals", async (request) => {
    // Read-only approval inbox accepts the device token (odc_) in addition to the session.
    const principal = await requireAnyPrincipal(ctx, request);
    await requirePermission(ctx, request, principal, "approval.read", { type: "approval" });
    const query = parseInput(
      z.object({
        source: z.enum(["app_entitlement", "mcp_tool"]).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        offset: z.coerce.number().int().min(0).max(10_000).default(0),
      }),
      request.query ?? {},
      "query",
    );
    const page = await listPendingApprovals(ctx, {
      orgId: principal.orgId,
      scope: await resolveScope(ctx, principal),
      source: query.source,
      limit: query.limit ?? 20,
      offset: query.offset ?? 0,
    });
    // Intentionally not audited per list: the parent read model can be polled by every device,
    // while each decision is audited exactly once when it changes state.
    return {
      items: page.items.map(serializeApproval),
      next_offset: page.nextOffset,
      request_id: currentRequestId(request),
    };
  });

  app.post("/api/v1/approvals/:id/decision", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(z.object({ id: z.string().uuid() }), request.params, "params");
    const body = parseInput(
      z.object({
        source: z.enum(["app_entitlement", "mcp_tool"]),
        decision: z.enum(["approve", "reject"]),
        reason: z.string().trim().max(500).optional(),
      }),
      request.body ?? {},
    );
    await requirePermission(ctx, request, principal, "approval.decide", { type: "approval", id });
    const targetStatus = body.decision === "approve" ? "approved" : "rejected";
    const reason = body.reason ? body.reason : null;
    const requestId = currentRequestId(request);

    if (body.source === "app_entitlement") {
      await requirePermission(ctx, request, principal, "app.entitlement.approve", { type: "app_entitlement", id });
      const row = await findAppEntitlement(ctx, principal.orgId, id);
      if (!row) throw notFound("approval not found");
      await requireDecisionScope(ctx, request, principal, {
        teamId: row.team_id,
        resourceType: "app_entitlement",
        resourceId: id,
      });
      if (row.user_id === principal.userId) {
        denySelfDecision(ctx, request, principal, {
          source: "app_entitlement",
          id,
          teamId: row.team_id,
          requesterId: row.user_id,
        });
      }
      if (row.state === targetStatus) {
        return serializeAppEntitlementDecision(row, false, requestId);
      }
      if (row.state !== "pending") {
        throw conflict("approval has already been decided", "invalid_state_transition");
      }
      const now = Date.now();
      const updated = await decideAppEntitlement(ctx, {
        orgId: principal.orgId,
        id,
        state: targetStatus,
        actorId: principal.userId,
        reason,
        now,
      });
      if (!updated) {
        const current = await findAppEntitlement(ctx, principal.orgId, id);
        if (current?.state === targetStatus) {
          return serializeAppEntitlementDecision(current, false, requestId);
        }
        throw conflict("approval state changed", "invalid_state_transition");
      }
      auditFromRequest(ctx, {
        request,
        principal,
        action: "approval.decided",
        resourceType: "approval",
        resourceId: id,
        outcome: "success",
        detail: {
          source: "app_entitlement",
          decision: targetStatus,
          changed: true,
          team_id: updated.team_id,
          requested_by: updated.user_id,
          resource_id: updated.app_id,
          reason,
          via: "approval_inbox",
        },
      });
      return serializeAppEntitlementDecision(updated, true, requestId);
    }

    await requirePermission(ctx, request, principal, "mcp.tool.approve", { type: "mcp_tool", id });
    const row = await findMcpInvocationApproval(ctx, principal.orgId, id);
    if (!row) throw notFound("approval not found");
    await requireDecisionScope(ctx, request, principal, {
      teamId: row.team_id,
      resourceType: "approval",
      resourceId: id,
    });
    if (row.requested_by === principal.userId) {
      denySelfDecision(ctx, request, principal, {
        source: "mcp_tool",
        id,
        teamId: row.team_id,
        requesterId: row.requested_by,
      });
    }
    if (row.status === targetStatus) {
      return serializeMcpDecision(row, false, requestId);
    }
    if (row.status !== "pending") {
      throw conflict("approval has already been decided", "invalid_state_transition");
    }
    const decided = await decideMcpInvocationApproval(ctx, {
      orgId: principal.orgId,
      id,
      status: targetStatus,
      actorId: principal.userId,
      comment: reason,
      now: Date.now(),
    });
    if (!decided) throw notFound("approval not found");
    if (!decided.changed && decided.row.status !== targetStatus) {
      throw conflict("approval state changed", "invalid_state_transition");
    }
    if (decided.changed) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "approval.decided",
        resourceType: "approval",
        resourceId: id,
        outcome: "success",
        detail: {
          source: "mcp_tool",
          decision: targetStatus,
          changed: true,
          team_id: decided.row.team_id,
          requested_by: decided.row.requested_by,
          tool_id: decided.row.subject_id,
          reason,
          via: "approval_inbox",
        },
      });
    }
    return serializeMcpDecision(decided.row, decided.changed, requestId);
  });
}
