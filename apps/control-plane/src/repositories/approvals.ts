// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import { jsonObject } from "../lib/json";

/**
 * P0-M6 read-only approval inbox.
 *
 * The module never decides anything: app entitlement decisions keep using
 * `/api/v1/app-entitlements/:id/{approve,reject,revoke}` and MCP approvals stay on their existing
 * P1 write path. This read model only aggregates what is waiting.
 */
export type ApprovalSource = "app_entitlement" | "mcp_tool";

export type ApprovalScope =
  | { kind: "org" }
  | { kind: "own"; userId: string }
  | { kind: "teams"; userId: string; teamIds: string[] };

export interface ApprovalItem {
  id: string;
  source: ApprovalSource;
  title: string;
  requested_by: string;
  team_id: string | null;
  resource_id: string;
  resource_name: string | null;
  created_at: number;
  expires_at: number | null;
  action_endpoint: string | null;
  metadata: Record<string, unknown>;
}

interface AppEntitlementApprovalRow {
  id: string;
  user_id: string;
  team_id: string;
  app_id: string;
  app_name: string;
  team_name: string;
  created_at: number;
}

interface McpToolApprovalRow {
  id: string;
  requested_by: string;
  team_id: string | null;
  subject_id: string;
  action: string;
  metadata: unknown;
  created_at: number;
  expires_at: number | null;
}

function ownOrTeamClause(
  scope: ApprovalScope,
  userColumn: string,
  teamColumn: string,
  params: unknown[],
): string | null {
  if (scope.kind === "org") return null;
  if (scope.kind === "own") {
    params.push(scope.userId);
    return `${userColumn} = ?`;
  }
  params.push(scope.userId);
  if (scope.teamIds.length === 0) return `${userColumn} = ?`;
  const placeholders = scope.teamIds.map(() => "?").join(",");
  params.push(...scope.teamIds);
  return `(${userColumn} = ? OR ${teamColumn} IN (${placeholders}))`;
}

export async function listPendingApprovals(
  ctx: AppContext,
  input: {
    orgId: string;
    scope: ApprovalScope;
    source?: ApprovalSource;
    limit: number;
    offset: number;
  },
): Promise<{ items: ApprovalItem[]; nextOffset: number | null }> {
  // Each source is read up to offset+limit+1, then merged and sliced so the combined ordering is
  // correct without a UNION across two differently-shaped tables.
  const fetchLimit = input.offset + input.limit + 1;
  const items: ApprovalItem[] = [];

  if (input.source !== "mcp_tool") {
    const params: unknown[] = [input.orgId];
    const scopeClause = ownOrTeamClause(input.scope, "e.user_id", "e.team_id", params);
    params.push(fetchLimit);
    const rows = await ctx.dbPort.all<AppEntitlementApprovalRow>(
      `SELECT e.id, e.user_id, e.team_id, e.app_id, e.created_at,
              a.name AS app_name, t.name AS team_name
         FROM app_entitlements e
         JOIN applications a ON a.id = e.app_id AND a.org_id = e.org_id
         JOIN teams t ON t.id = e.team_id AND t.org_id = e.org_id
        WHERE e.org_id = ? AND e.state = 'pending'
          ${scopeClause ? `AND ${scopeClause}` : ""}
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT ?`,
      params,
    );
    for (const row of rows) {
      items.push({
        id: row.id,
        source: "app_entitlement",
        title: `App entitlement: ${row.app_name}`,
        requested_by: row.user_id,
        team_id: row.team_id,
        resource_id: row.app_id,
        resource_name: row.app_name,
        created_at: row.created_at,
        expires_at: null,
        action_endpoint: `/api/v1/app-entitlements/${row.id}/approve`,
        metadata: { team_name: row.team_name },
      });
    }
  }

  if (input.source !== "app_entitlement") {
    const params: unknown[] = [input.orgId];
    const scopeClause = ownOrTeamClause(input.scope, "ap.requested_by", "ap.team_id", params);
    params.push(fetchLimit);
    const rows = await ctx.dbPort.all<McpToolApprovalRow>(
      `SELECT ap.id, ap.requested_by, ap.team_id, ap.subject_id, ap.action,
              ap.metadata, ap.created_at, ap.expires_at
         FROM approvals ap
        WHERE ap.org_id = ? AND ap.subject_type = 'mcp_tool' AND ap.action = 'invoke' AND ap.status = 'pending'
          ${scopeClause ? `AND ${scopeClause}` : ""}
        ORDER BY ap.created_at DESC, ap.id DESC
        LIMIT ?`,
      params,
    );
    for (const row of rows) {
      const metadata = jsonObject(row.metadata);
      const toolName = typeof metadata.tool_name === "string" ? metadata.tool_name : row.subject_id;
      items.push({
        id: row.id,
        source: "mcp_tool",
        title: `MCP tool approval: ${toolName}`,
        requested_by: row.requested_by,
        team_id: row.team_id,
        resource_id: row.subject_id,
        resource_name: toolName,
        created_at: row.created_at,
        expires_at: row.expires_at,
        // MCP invocation approvals are still P1 on the write side; this read model exposes no
        // decision endpoint until that decision path is frozen.
        action_endpoint: null,
        metadata,
      });
    }
  }

  items.sort((left, right) => right.created_at - left.created_at || right.id.localeCompare(left.id));
  const page = items.slice(input.offset, input.offset + input.limit);
  const hasMore = items.length > input.offset + input.limit;
  return { items: page, nextOffset: hasMore ? input.offset + input.limit : null };
}
