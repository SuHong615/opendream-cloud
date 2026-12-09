// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import { canonicalRole } from "../lib/permissions";
import { listAdminTeamIds } from "../repositories/teams";
import { listPendingApprovals, type ApprovalItem, type ApprovalScope } from "../repositories/approvals";
import { requirePermission } from "../services/authz";
import { currentRequestId, parseInput, requireSession } from "./shared";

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

export function registerApprovalRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get("/api/v1/approvals", async (request) => {
    const principal = await requireSession(ctx, request);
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
    // while the approving action itself is audited by the existing entitlement/MCP endpoints.
    return {
      items: page.items.map(serializeApproval),
      next_offset: page.nextOffset,
      request_id: currentRequestId(request),
    };
  });
}
