// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import { randomId } from "../lib/crypto";
import { ApiError, notFound } from "../lib/errors";
import { listTeamIdsForUser } from "./teams";

/**
 * P0-M4c MCP control-plane persistence.
 *
 * Connection/Tool/Policy/Invocation facts live here and in migrations 0022 (PG) / 0020 (SQLite).
 * mcp-hub remains the protocol data plane; this repository never talks to an upstream MCP server.
 */

export type McpTransport = "http" | "sse" | "stdio";
export type McpConnectionState = "active" | "disabled" | "error";
export type McpToolAccess = "read" | "write";
export type McpToolRisk = "low" | "medium" | "high";
export type McpToolState = "active" | "disabled";
export type McpPolicyEffect = "allow" | "ask" | "deny";
export type McpPolicyScope = "org" | "team" | "role";
export type McpInvocationStatus = "allowed" | "denied" | "approval_required" | "error";

export interface McpConnectionRow {
  id: string;
  org_id: string;
  team_id: string | null;
  name: string;
  transport: McpTransport;
  endpoint: string | null;
  auth_secret_ref: string | null;
  state: McpConnectionState;
  created_by: string;
  created_at: number;
  updated_at: number;
}

export interface McpToolRow {
  id: string;
  org_id: string;
  connection_id: string;
  name: string;
  description: string | null;
  input_schema: string | Record<string, unknown>;
  access: McpToolAccess;
  risk: McpToolRisk;
  state: McpToolState;
  created_at: number;
  updated_at: number;
}

export interface McpToolWithConnection extends McpToolRow {
  connection_name: string;
  connection_team_id: string | null;
  connection_transport: McpTransport;
  connection_endpoint: string | null;
  connection_state: McpConnectionState;
}

export interface McpToolPolicyRow {
  id: string;
  org_id: string;
  tool_id: string;
  effect: McpPolicyEffect;
  scope: McpPolicyScope;
  subject_id: string | null;
  reason: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
}

export function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value ?? {};
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

/** API view: references/endpoints are never returned, only whether they are configured. */
export function connectionView(row: McpConnectionRow): Record<string, unknown> {
  return {
    id: row.id,
    org_id: row.org_id,
    team_id: row.team_id,
    name: row.name,
    transport: row.transport,
    endpoint_configured: Boolean(row.endpoint),
    auth_secret_ref_configured: Boolean(row.auth_secret_ref),
    state: row.state,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function toolView(row: McpToolWithConnection): Record<string, unknown> {
  return {
    id: row.id,
    org_id: row.org_id,
    connection_id: row.connection_id,
    connection_name: row.connection_name,
    name: row.name,
    description: row.description,
    input_schema: parseJson(row.input_schema),
    access: row.access,
    risk: row.risk,
    state: row.state,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function policyView(row: McpToolPolicyRow): Record<string, unknown> {
  return {
    id: row.id,
    org_id: row.org_id,
    tool_id: row.tool_id,
    effect: row.effect,
    scope: row.scope,
    subject_id: row.subject_id,
    reason: row.reason,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function listConnections(ctx: AppContext, orgId: string): Promise<McpConnectionRow[]> {
  return ctx.dbPort.all<McpConnectionRow>(
    "SELECT * FROM mcp_connections WHERE org_id = ? ORDER BY created_at DESC, id",
    [orgId],
  );
}

export async function findConnection(ctx: AppContext, orgId: string, connectionId: string): Promise<McpConnectionRow | undefined> {
  return (
    (await ctx.dbPort.get<McpConnectionRow>(
      "SELECT * FROM mcp_connections WHERE org_id = ? AND id = ?",
      [orgId, connectionId],
    )) ?? undefined
  );
}

export async function teamBelongsToOrg(ctx: AppContext, orgId: string, teamId: string): Promise<boolean> {
  return (
    (await ctx.dbPort.get<{ id: string }>("SELECT id FROM teams WHERE org_id = ? AND id = ?", [orgId, teamId])) !== null
  );
}

export async function createConnection(
  ctx: AppContext,
  input: {
    orgId: string;
    teamId: string | null;
    name: string;
    transport: McpTransport;
    endpoint: string | null;
    authSecretRef: string | null;
    createdBy: string;
  },
): Promise<McpConnectionRow> {
  if (input.teamId !== null && !(await teamBelongsToOrg(ctx, input.orgId, input.teamId))) {
    // Cross-tenant team ids are indistinguishable from missing teams.
    throw notFound("team not found");
  }
  const existing = await ctx.dbPort.get<{ id: string }>(
    "SELECT id FROM mcp_connections WHERE org_id = ? AND name = ?",
    [input.orgId, input.name],
  );
  if (existing) throw new ApiError({ code: "conflict", message: "mcp connection name already exists", details: { name: input.name } });
  const id = randomId();
  const now = Date.now();
  await ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      await tx.run(
        `INSERT INTO mcp_connections
           (id, org_id, team_id, name, transport, endpoint, auth_secret_ref, state, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        [id, input.orgId, input.teamId, input.name, input.transport, input.endpoint, input.authSecretRef, input.createdBy, now, now],
      );
    },
    { userId: input.createdBy },
  );
  const created = await findConnection(ctx, input.orgId, id);
  if (!created) throw new Error("mcp connection creation failed");
  return created;
}

export async function updateConnection(
  ctx: AppContext,
  input: {
    orgId: string;
    connectionId: string;
    patch: {
      teamId?: string | null;
      name?: string;
      transport?: McpTransport;
      endpoint?: string | null;
      authSecretRef?: string | null;
      state?: McpConnectionState;
    };
    actorId: string;
  },
): Promise<McpConnectionRow> {
  const current = await findConnection(ctx, input.orgId, input.connectionId);
  if (!current) throw notFound("mcp connection not found");
  if (input.patch.teamId !== undefined && input.patch.teamId !== null) {
    if (!(await teamBelongsToOrg(ctx, input.orgId, input.patch.teamId))) throw notFound("team not found");
  }
  if (input.patch.name !== undefined && input.patch.name !== current.name) {
    const duplicate = await ctx.dbPort.get<{ id: string }>(
      "SELECT id FROM mcp_connections WHERE org_id = ? AND name = ? AND id <> ?",
      [input.orgId, input.patch.name, input.connectionId],
    );
    if (duplicate) throw new ApiError({ code: "conflict", message: "mcp connection name already exists", details: { name: input.patch.name } });
  }
  const sets: string[] = [];
  const params: unknown[] = [];
  const assign = (column: string, value: unknown) => {
    sets.push(`${column} = ?`);
    params.push(value);
  };
  if (input.patch.teamId !== undefined) assign("team_id", input.patch.teamId);
  if (input.patch.name !== undefined) assign("name", input.patch.name);
  if (input.patch.transport !== undefined) assign("transport", input.patch.transport);
  if (input.patch.endpoint !== undefined) assign("endpoint", input.patch.endpoint);
  if (input.patch.authSecretRef !== undefined) assign("auth_secret_ref", input.patch.authSecretRef);
  if (input.patch.state !== undefined) assign("state", input.patch.state);
  if (sets.length === 0) return current;
  assign("updated_at", Date.now());
  params.push(input.orgId, input.connectionId);
  await ctx.dbPort.withTenant(
    input.orgId,
    (tx) => tx.run(`UPDATE mcp_connections SET ${sets.join(", ")} WHERE org_id = ? AND id = ?`, params),
    { userId: input.actorId },
  );
  const updated = await findConnection(ctx, input.orgId, input.connectionId);
  if (!updated) throw notFound("mcp connection not found");
  return updated;
}

export async function deleteConnection(ctx: AppContext, orgId: string, connectionId: string, actorId: string): Promise<boolean> {
  const existing = await findConnection(ctx, orgId, connectionId);
  if (!existing) return false;
  await ctx.dbPort.withTenant(
    orgId,
    (tx) => tx.run("DELETE FROM mcp_connections WHERE org_id = ? AND id = ?", [orgId, connectionId]),
    { userId: actorId },
  );
  return true;
}

export async function listTools(
  ctx: AppContext,
  orgId: string,
  filter: { connectionId?: string } = {},
): Promise<McpToolWithConnection[]> {
  const params: unknown[] = [orgId];
  let sql = `SELECT t.*, c.name AS connection_name, c.team_id AS connection_team_id,
                    c.transport AS connection_transport, c.endpoint AS connection_endpoint,
                    c.state AS connection_state
               FROM mcp_tools t
               JOIN mcp_connections c ON c.id = t.connection_id AND c.org_id = t.org_id
              WHERE t.org_id = ?`;
  if (filter.connectionId) {
    sql += " AND t.connection_id = ?";
    params.push(filter.connectionId);
  }
  sql += " ORDER BY t.name, t.id";
  return ctx.dbPort.all<McpToolWithConnection>(sql, params);
}

export async function findTool(ctx: AppContext, orgId: string, toolId: string): Promise<McpToolWithConnection | undefined> {
  return (
    (await ctx.dbPort.get<McpToolWithConnection>(
      `SELECT t.*, c.name AS connection_name, c.team_id AS connection_team_id,
              c.transport AS connection_transport, c.endpoint AS connection_endpoint,
              c.state AS connection_state
         FROM mcp_tools t
         JOIN mcp_connections c ON c.id = t.connection_id AND c.org_id = t.org_id
        WHERE t.org_id = ? AND t.id = ?`,
      [orgId, toolId],
    )) ?? undefined
  );
}

export interface ToolCatalogEntry {
  name: string;
  description: string | null;
  inputSchema: Record<string, unknown>;
  access: McpToolAccess;
  risk: McpToolRisk;
}

/** Idempotent catalogue upsert; tools missing from the fresh snapshot are disabled, never deleted. */
export async function upsertToolCatalog(
  ctx: AppContext,
  orgId: string,
  connectionId: string,
  catalog: ToolCatalogEntry[],
): Promise<McpToolRow[]> {
  const now = Date.now();
  const names = new Set(catalog.map((tool) => tool.name));
  await ctx.dbPort.withTenant(
    orgId,
    async (tx) => {
      const existing = await tx.all<McpToolRow>(
        "SELECT * FROM mcp_tools WHERE org_id = ? AND connection_id = ?",
        [orgId, connectionId],
      );
      const byName = new Map(existing.map((tool) => [tool.name, tool]));
      for (const entry of catalog) {
        const inputSchema = JSON.stringify(entry.inputSchema ?? {});
        const current = byName.get(entry.name);
        if (current) {
          await tx.run(
            `UPDATE mcp_tools
                SET description = ?, input_schema = ?, access = ?, risk = ?, state = 'active', updated_at = ?
              WHERE org_id = ? AND id = ?`,
            [entry.description, inputSchema, entry.access, entry.risk, now, orgId, current.id],
          );
        } else {
          await tx.run(
            `INSERT INTO mcp_tools
               (id, org_id, connection_id, name, description, input_schema, access, risk, state, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
            [randomId(), orgId, connectionId, entry.name, entry.description, inputSchema, entry.access, entry.risk, now, now],
          );
        }
      }
      for (const tool of existing) {
        if (!names.has(tool.name) && tool.state !== "disabled") {
          await tx.run("UPDATE mcp_tools SET state = 'disabled', updated_at = ? WHERE org_id = ? AND id = ?", [now, orgId, tool.id]);
        }
      }
    },
    { userId: undefined },
  );
  return ctx.dbPort.all<McpToolRow>(
    "SELECT * FROM mcp_tools WHERE org_id = ? AND connection_id = ? ORDER BY name, id",
    [orgId, connectionId],
  );
}

export async function policiesForTool(ctx: AppContext, orgId: string, toolId: string): Promise<McpToolPolicyRow[]> {
  return ctx.dbPort.all<McpToolPolicyRow>(
    "SELECT id, org_id, tool_id, effect, scope, subject_id, reason, created_by, created_at, updated_at FROM mcp_tool_policies WHERE org_id = ? AND tool_id = ? ORDER BY scope, subject_id",
    [orgId, toolId],
  );
}

/** Upsert one (tool, scope, subject) policy row. Scope org has no subject. */
export async function upsertToolPolicy(
  ctx: AppContext,
  input: {
    orgId: string;
    tool: McpToolRow;
    connectionId: string;
    effect: McpPolicyEffect;
    scope: McpPolicyScope;
    subjectId: string | null;
    reason: string | null;
    createdBy: string;
  },
): Promise<McpToolPolicyRow> {
  const now = Date.now();
  const subjectType = input.scope === "org" ? "org" : input.scope;
  await ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      const existing = await tx.get<{ id: string }>(
        "SELECT id FROM mcp_tool_policies WHERE org_id = ? AND tool_id = ? AND scope = ? AND coalesce(subject_id, '') = ?",
        [input.orgId, input.tool.id, input.scope, input.subjectId ?? ""],
      );
      if (existing) {
        await tx.run(
          `UPDATE mcp_tool_policies
              SET effect = ?, reason = ?, subject_type = ?, subject_role = ?, updated_at = ?
            WHERE org_id = ? AND id = ?`,
          [input.effect, input.reason, subjectType, input.scope === "role" ? input.subjectId : null, now, input.orgId, existing.id],
        );
        return;
      }
      await tx.run(
        `INSERT INTO mcp_tool_policies
           (id, org_id, server_id, tool_name, effect, subject_type, subject_id, subject_role,
            priority, created_by, created_at, updated_at, constraints, require_explicit_allow,
            tool_id, scope, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 100, ?, ?, ?, NULL, 1, ?, ?, ?)`,
        [
          randomId(),
          input.orgId,
          input.connectionId,
          input.tool.name,
          input.effect,
          subjectType,
          input.subjectId,
          input.scope === "role" ? input.subjectId : null,
          input.createdBy,
          now,
          now,
          input.tool.id,
          input.scope,
          input.reason,
        ],
      );
    },
    { userId: input.createdBy },
  );
  const row = await ctx.dbPort.get<McpToolPolicyRow>(
    "SELECT id, org_id, tool_id, effect, scope, subject_id, reason, created_by, created_at, updated_at FROM mcp_tool_policies WHERE org_id = ? AND tool_id = ? AND scope = ? AND coalesce(subject_id, '') = ?",
    [input.orgId, input.tool.id, input.scope, input.subjectId ?? ""],
  );
  if (!row) throw new Error("mcp tool policy upsert failed");
  return row;
}

export async function recordInvocation(
  ctx: AppContext,
  input: {
    orgId: string;
    toolId: string;
    connectionId: string;
    principal: string;
    status: McpInvocationStatus;
    requestId: string | null;
    latencyMs: number;
    approvalId?: string | null;
  },
): Promise<string> {
  const id = randomId();
  await ctx.dbPort.run(
    `INSERT INTO mcp_tool_invocations
       (id, org_id, tool_id, connection_id, principal, status, request_id, latency_ms, approval_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, input.orgId, input.toolId, input.connectionId, input.principal, input.status, input.requestId, input.latencyMs, input.approvalId ?? null, Date.now()],
  );
  return id;
}

export async function listInvocations(ctx: AppContext, orgId: string, toolId?: string): Promise<Array<Record<string, unknown>>> {
  const params: unknown[] = [orgId];
  let sql = "SELECT * FROM mcp_tool_invocations WHERE org_id = ?";
  if (toolId) {
    sql += " AND tool_id = ?";
    params.push(toolId);
  }
  sql += " ORDER BY created_at DESC, id";
  return ctx.dbPort.all<Record<string, unknown>>(sql, params);
}

export async function findApprovedInvocationApproval(
  ctx: AppContext,
  orgId: string,
  toolId: string,
  principalId: string,
): Promise<string | undefined> {
  const row = await ctx.dbPort.get<{ id: string }>(
    `SELECT id FROM approvals
      WHERE org_id = ? AND subject_type = 'mcp_tool' AND subject_id = ? AND action = 'invoke'
        AND status = 'approved' AND requested_by = ?
        AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY decided_at DESC, created_at DESC
      LIMIT 1`,
    [orgId, toolId, principalId, Date.now()],
  );
  return row?.id;
}

/** Approval flow is P1; M4c only leaves a durable pending request record. */
export async function createPendingInvocationApproval(
  ctx: AppContext,
  input: {
    orgId: string;
    teamId: string | null;
    toolId: string;
    toolName: string;
    connectionId: string;
    requestedBy: string;
    requestId: string | null;
  },
): Promise<string> {
  const id = randomId();
  const now = Date.now();
  await ctx.dbPort.run(
    `INSERT INTO approvals
       (id, org_id, team_id, subject_type, subject_id, action, status, requested_by, comment, metadata, created_at, decided_at, expires_at)
     VALUES (?, ?, ?, 'mcp_tool', ?, 'invoke', 'pending', ?, NULL, ?, ?, NULL, ?)`,
    [
      id,
      input.orgId,
      input.teamId,
      input.toolId,
      input.requestedBy,
      JSON.stringify({ tool_name: input.toolName, connection_id: input.connectionId, request_id: input.requestId }),
      now,
      now + 24 * 60 * 60 * 1000,
    ],
  );
  return id;
}

export async function teamIdsForPrincipal(ctx: AppContext, orgId: string, userId: string): Promise<string[]> {
  return listTeamIdsForUser(ctx, orgId, userId);
}
