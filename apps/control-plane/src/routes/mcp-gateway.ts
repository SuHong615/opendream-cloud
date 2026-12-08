// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import type { Principal } from "../types";
import { ApiError, badRequest, notFound } from "../lib/errors";
import { McpTicketSigner } from "../lib/mcp-ticket";
import { auditFromRequest } from "../services/audit";
import { hasPermission, requirePermission } from "../services/authz";
import { currentRequestId, parseInput, requireCsrf, requireSession } from "./shared";
import {
  connectionView,
  createConnection,
  createPendingInvocationApproval,
  deleteConnection,
  findApprovedInvocationApproval,
  findConnection,
  findTool,
  listConnections,
  listTools,
  parseJson,
  policiesForTool,
  policyView,
  recordInvocation,
  teamIdsForPrincipal,
  toolView,
  updateConnection,
  upsertToolCatalog,
  upsertToolPolicy,
  type McpInvocationStatus,
  type McpPolicyEffect,
  type McpPolicyScope,
  type McpToolWithConnection,
  type ToolCatalogEntry,
} from "../repositories/mcp-gateway";

/**
 * P0-M4c MCP control plane.
 *
 * The control plane owns Connection/Tool/Policy/Invocation facts and performs the authorization
 * decision. mcp-hub remains the only component that speaks MCP upstream: every invocation carries
 * a short-lived EdDSA ticket bound to the org/connection/tool, and client `x-oc-*` headers are
 * never forwarded. Default deny is absolute: an absent policy is a denial, and upstream failures
 * never degrade into an allow.
 */

// A reference always carries a scheme (env:NAME, vault://..., kms://...); a bare string is
// treated as plaintext and rejected so secrets cannot be persisted by accident.
const SECRET_REF_PATTERN = /^[a-z][a-z0-9+.-]*:[A-Za-z0-9_./:@+-]+$/u;

function looksLikePlaintextSecret(value: string): boolean {
  return /^(sk-|ghp_|xox[baprs]-)/iu.test(value) || /\bBearer\s/u.test(value);
}

const secretRefSchema = z
  .string()
  .min(1)
  .max(300)
  .refine((value) => SECRET_REF_PATTERN.test(value) && !looksLikePlaintextSecret(value), {
    message: "auth_secret_ref must be a scheme-prefixed secret reference (e.g. env:NAME), not a plaintext secret",
  });

const transportSchema = z.enum(["http", "sse", "stdio"]);
const connectionStateSchema = z.enum(["active", "disabled", "error"]);

const createConnectionSchema = z.object({
  name: z.string().min(1).max(120),
  team_id: z.string().min(1).nullable().optional(),
  transport: transportSchema,
  endpoint: z.string().url().nullable().optional(),
  auth_secret_ref: secretRefSchema.nullable().optional(),
  state: connectionStateSchema.optional(),
});

const updateConnectionSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  team_id: z.string().min(1).nullable().optional(),
  transport: transportSchema.optional(),
  endpoint: z.string().url().nullable().optional(),
  auth_secret_ref: secretRefSchema.nullable().optional(),
  state: connectionStateSchema.optional(),
});

const policySchema = z.object({
  effect: z.enum(["allow", "ask", "deny"]),
  scope: z.enum(["org", "team", "role"]),
  subject_id: z.string().min(1).max(200).nullable().optional(),
  reason: z.string().max(500).nullable().optional(),
});

const invokeSchema = z.object({
  arguments: z.record(z.unknown()).optional(),
});

const toolIdParams = z.object({ toolId: z.string().min(1) });
const connectionIdParams = z.object({ connectionId: z.string().min(1) });

const toolCatalogSchema = z.object({
  tools: z.array(
    z.object({
      name: z.string().min(1).max(200),
      description: z.string().nullable().optional(),
      input_schema: z.record(z.unknown()).optional(),
      access: z.enum(["read", "write"]).optional(),
      risk: z.enum(["low", "medium", "high"]).optional(),
      read_only: z.boolean().optional(),
      destructive: z.boolean().optional(),
    }),
  ),
});

function requireEndpointForTransport(transport: "http" | "sse" | "stdio", endpoint: string | null | undefined): void {
  if (transport !== "stdio" && !endpoint) {
    throw badRequest("endpoint is required for http/sse transports", { transport });
  }
}

function upstreamUnavailable(message: string, details?: Record<string, unknown>): ApiError {
  return new ApiError({ code: "upstream_unavailable", status: 502, message, details });
}

function mcpDenied(message: string, details?: Record<string, unknown>): ApiError {
  return new ApiError({ code: "mcp_tool_denied", status: 403, message, details });
}

function approvalRequired(message: string, details?: Record<string, unknown>): ApiError {
  return new ApiError({ code: "approval_required", status: 403, message, details });
}

async function orgSlug(ctx: AppContext, orgId: string): Promise<string> {
  const row = await ctx.dbPort.get<{ slug: string }>("SELECT slug FROM orgs WHERE id = ?", [orgId]);
  if (!row) throw notFound("organization not found");
  return row.slug;
}

/** Read/write visibility: org-level rows are visible to every reader; team rows only to the team. */
function connectionVisibleToUser(connection: { team_id: string | null }, principal: Principal, teamIds: string[]): boolean {
  if (principal.role === "org_admin" || principal.role === "auditor") return true;
  if (connection.team_id === null) return true;
  return teamIds.includes(connection.team_id);
}

async function teamIds(ctx: AppContext, principal: Principal): Promise<string[]> {
  return teamIdsForPrincipal(ctx, principal.orgId, principal.userId);
}

interface HubResponse {
  status: number;
  body: unknown;
}

/** Internal mcp-hub call. Deliberately builds fresh headers: client `x-oc-*` headers never leak. */
async function hubCall(
  ctx: AppContext,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<HubResponse> {
  const target = `${ctx.env.MCP_HUB_URL.replace(/\/+$/u, "")}${path}`;
  let response: Response;
  try {
    response = await fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw upstreamUnavailable("mcp-hub unavailable", { reason: "mcp_hub_unreachable" });
  }
  const payload = response.status === 204 ? null : await response.json().catch(() => null);
  if (response.status === 424) {
    throw new ApiError({ code: "precondition_failed", status: 424, message: "mcp-hub dependency unavailable", details: { hub_status: 424 } });
  }
  if (!response.ok) {
    throw upstreamUnavailable("mcp-hub returned an error", { hub_status: response.status });
  }
  return { status: response.status, body: payload };
}

function invocationRequestId(request: FastifyRequest): string {
  return currentRequestId(request);
}

async function recordDecision(
  ctx: AppContext,
  principal: Principal,
  request: FastifyRequest,
  input: {
    tool: McpToolWithConnection;
    status: McpInvocationStatus;
    reason?: string;
    latencyMs?: number;
    approvalId?: string | null;
  },
): Promise<void> {
  const requestId = invocationRequestId(request);
  await recordInvocation(ctx, {
    orgId: principal.orgId,
    toolId: input.tool.id,
    connectionId: input.tool.connection_id,
    principal: principal.userId,
    status: input.status,
    requestId,
    latencyMs: input.latencyMs ?? 0,
    approvalId: input.approvalId ?? null,
  });
  auditFromRequest(ctx, {
    request,
    principal,
    action: "mcp.tool.invoked",
    resourceType: "mcp_tool",
    resourceId: input.tool.id,
    outcome: input.status === "allowed" ? "success" : input.status === "error" ? "error" : "denied",
    detail: {
      connection_id: input.tool.connection_id,
      tool_name: input.tool.name,
      access: input.tool.access,
      status: input.status,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.approvalId ? { approval_id: input.approvalId } : {}),
      latency_ms: input.latencyMs ?? 0,
      request_id: requestId,
    },
  });
}

interface Decision {
  effect: McpPolicyEffect | "none";
  reason: string | null;
  policyId: string | null;
}

/**
 * Decision chain (frozen): org policy -> tool policy (team/role) -> role grant -> team membership.
 * Precedence is deny > ask > allow; no applicable row is a denial.
 */
export function resolvePolicyEffect(
  principal: Principal,
  policies: Array<{ effect: McpPolicyEffect; scope: McpPolicyScope; subject_id: string | null; id: string }>,
  principalTeamIds: string[],
): Decision {
  const applicable = policies.filter((policy) => {
    if (policy.scope === "org") return true;
    if (policy.scope === "role") return policy.subject_id === principal.role;
    if (policy.scope === "team") return Boolean(policy.subject_id && principalTeamIds.includes(policy.subject_id));
    return false;
  });
  const deny = applicable.find((policy) => policy.effect === "deny");
  if (deny) return { effect: "deny", reason: "policy_denied", policyId: deny.id };
  if (applicable.length === 0) return { effect: "none", reason: "no_policy", policyId: null };
  const ask = applicable.find((policy) => policy.effect === "ask");
  if (ask) return { effect: "ask", reason: "policy_ask", policyId: ask.id };
  return { effect: "allow", reason: "policy_allow", policyId: applicable[0]?.id ?? null };
}

export function registerMcpGatewayRoutes(app: FastifyInstance, ctx: AppContext): void {
  // ---------------- Connections
  app.get("/api/v1/mcp/connections", async (request) => {
    const principal = await requireSession(ctx, request);
    await requirePermission(ctx, request, principal, "mcp.connection.read", { type: "mcp_connection" });
    const visibleTeams = await teamIds(ctx, principal);
    const rows = (await listConnections(ctx, principal.orgId)).filter((row) =>
      connectionVisibleToUser(row, principal, visibleTeams),
    );
    return { items: rows.map(connectionView), next_cursor: null, request_id: currentRequestId(request) };
  });

  app.post("/api/v1/mcp/connections", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "mcp.connection.manage", { type: "mcp_connection" });
    const body = parseInput(createConnectionSchema, request.body ?? {});
    requireEndpointForTransport(body.transport, body.endpoint);
    const created = await createConnection(ctx, {
      orgId: principal.orgId,
      teamId: body.team_id ?? null,
      name: body.name,
      transport: body.transport,
      endpoint: body.endpoint ?? null,
      authSecretRef: body.auth_secret_ref ?? null,
      createdBy: principal.userId,
    });
    if (body.state && body.state !== "active") {
      await updateConnection(ctx, {
        orgId: principal.orgId,
        connectionId: created.id,
        patch: { state: body.state },
        actorId: principal.userId,
      });
    }
    auditFromRequest(ctx, {
      request,
      principal,
      action: "mcp.connection.created",
      resourceType: "mcp_connection",
      resourceId: created.id,
      outcome: "success",
      detail: { name: created.name, transport: created.transport, team_id: created.team_id },
    });
    const view = connectionView((await findConnection(ctx, principal.orgId, created.id)) ?? created);
    return reply.code(201).send({ ...view, request_id: currentRequestId(request) });
  });

  app.patch("/api/v1/mcp/connections/:connectionId", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "mcp.connection.manage", { type: "mcp_connection" });
    const params = parseInput(connectionIdParams, request.params, "params");
    const body = parseInput(updateConnectionSchema, request.body ?? {});
    const current = await findConnection(ctx, principal.orgId, params.connectionId);
    if (!current) throw notFound("mcp connection not found");
    const nextTransport = body.transport ?? current.transport;
    const nextEndpoint = body.endpoint !== undefined ? body.endpoint : current.endpoint;
    requireEndpointForTransport(nextTransport, nextEndpoint);
    const updated = await updateConnection(ctx, {
      orgId: principal.orgId,
      connectionId: params.connectionId,
      patch: {
        ...(body.team_id !== undefined ? { teamId: body.team_id } : {}),
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.transport !== undefined ? { transport: body.transport } : {}),
        ...(body.endpoint !== undefined ? { endpoint: body.endpoint } : {}),
        ...(body.auth_secret_ref !== undefined ? { authSecretRef: body.auth_secret_ref } : {}),
        ...(body.state !== undefined ? { state: body.state } : {}),
      },
      actorId: principal.userId,
    });
    auditFromRequest(ctx, {
      request,
      principal,
      action: "mcp.connection.updated",
      resourceType: "mcp_connection",
      resourceId: updated.id,
      outcome: "success",
      detail: { fields: Object.keys(body) },
    });
    return { ...connectionView(updated), request_id: currentRequestId(request) };
  });

  app.delete("/api/v1/mcp/connections/:connectionId", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "mcp.connection.manage", { type: "mcp_connection" });
    const params = parseInput(connectionIdParams, request.params, "params");
    const removed = await deleteConnection(ctx, principal.orgId, params.connectionId, principal.userId);
    if (!removed) throw notFound("mcp connection not found");
    auditFromRequest(ctx, {
      request,
      principal,
      action: "mcp.connection.deleted",
      resourceType: "mcp_connection",
      resourceId: params.connectionId,
      outcome: "success",
    });
    return reply.code(204).send();
  });

  // ---------------- Tool catalogue refresh (control-plane -> mcp-hub, no fabricated tools)
  app.post("/api/v1/mcp/connections/:connectionId/refresh", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "mcp.connection.manage", { type: "mcp_connection" });
    const params = parseInput(connectionIdParams, request.params, "params");
    const connection = await findConnection(ctx, principal.orgId, params.connectionId);
    if (!connection) throw notFound("mcp connection not found");
    if (connection.transport !== "stdio" && !connection.endpoint) {
      throw new ApiError({ code: "precondition_failed", status: 424, message: "connection endpoint missing", details: { reason: "endpoint_missing" } });
    }
    const hub = await hubCall(
      ctx,
      "/internal/mcp/connections/tools",
      {
        connection_id: connection.id,
        transport: connection.transport,
        endpoint: connection.endpoint,
        auth_secret_ref: connection.auth_secret_ref,
      },
      {
        "x-request-id": invocationRequestId(request),
        ...(ctx.env.MCP_INTERNAL_TOKEN ? { "x-oc-internal-token": ctx.env.MCP_INTERNAL_TOKEN } : {}),
      },
    );
    const parsed = toolCatalogSchema.safeParse(hub.body);
    if (!parsed.success) {
      throw new ApiError({ code: "precondition_failed", status: 424, message: "mcp-hub returned an invalid tool catalogue", details: { reason: "invalid_catalogue" } });
    }
    const catalog: ToolCatalogEntry[] = parsed.data.tools.map((tool) => {
      const access = tool.access ?? (tool.read_only === true ? "read" : "write");
      const risk = tool.risk ?? (tool.destructive === true || access === "write" ? "high" : "low");
      return {
        name: tool.name,
        description: tool.description ?? null,
        inputSchema: tool.input_schema ?? {},
        access,
        risk,
      };
    });
    const stored = await upsertToolCatalog(ctx, principal.orgId, connection.id, catalog);
    auditFromRequest(ctx, {
      request,
      principal,
      action: "mcp.connection.refreshed",
      resourceType: "mcp_connection",
      resourceId: connection.id,
      outcome: "success",
      detail: { tools: stored.length, names: catalog.map((tool) => tool.name) },
    });
    return {
      connection_id: connection.id,
      refreshed: stored.length,
      items: stored.map((tool) => ({
        id: tool.id,
        connection_id: tool.connection_id,
        name: tool.name,
        description: tool.description,
        input_schema: parseJson(tool.input_schema),
        access: tool.access,
        risk: tool.risk,
        state: tool.state,
      })),
      request_id: currentRequestId(request),
    };
  });

  // ---------------- Tools
  app.get("/api/v1/mcp/tools", async (request) => {
    const principal = await requireSession(ctx, request);
    await requirePermission(ctx, request, principal, "mcp.tool.read", { type: "mcp_tool" });
    const query = parseInput(
      z.object({ connection_id: z.string().optional() }).passthrough(),
      request.query ?? {},
      "query",
    );
    const visibleTeams = await teamIds(ctx, principal);
    const rows = (await listTools(ctx, principal.orgId, { connectionId: query.connection_id })).filter((tool) =>
      connectionVisibleToUser({ team_id: tool.connection_team_id }, principal, visibleTeams),
    );
    return { items: rows.map(toolView), next_cursor: null, request_id: currentRequestId(request) };
  });

  app.get("/api/v1/mcp/tools/:toolId", async (request) => {
    const principal = await requireSession(ctx, request);
    await requirePermission(ctx, request, principal, "mcp.tool.read", { type: "mcp_tool" });
    const params = parseInput(toolIdParams, request.params, "params");
    const tool = await findTool(ctx, principal.orgId, params.toolId);
    if (!tool) throw notFound("mcp tool not found");
    const visibleTeams = await teamIds(ctx, principal);
    if (!connectionVisibleToUser({ team_id: tool.connection_team_id }, principal, visibleTeams)) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "authz.denied",
        resourceType: "mcp_tool",
        resourceId: tool.id,
        outcome: "denied",
        detail: { reason: "team_scope", team_id: tool.connection_team_id },
      });
      throw mcpDenied("tool is scoped to another team", { reason: "team_scope" });
    }
    return { ...toolView(tool), request_id: currentRequestId(request) };
  });

  // ---------------- Tool policy (org_admin / security)
  app.put("/api/v1/mcp/tools/:toolId/policy", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "mcp.policy.manage", { type: "mcp_tool" });
    const params = parseInput(toolIdParams, request.params, "params");
    const body = parseInput(policySchema, request.body ?? {});
    const tool = await findTool(ctx, principal.orgId, params.toolId);
    if (!tool) throw notFound("mcp tool not found");
    const subjectId = body.scope === "org" ? null : (body.subject_id ?? null);
    if (body.scope !== "org" && !subjectId) {
      throw badRequest("subject_id is required for team/role scope", { scope: body.scope });
    }
    if (body.scope === "team") {
      const team = await ctx.dbPort.get<{ id: string }>("SELECT id FROM teams WHERE org_id = ? AND id = ?", [
        principal.orgId,
        subjectId,
      ]);
      if (!team) throw notFound("team not found");
    }
    if (body.scope === "role" && !["org_admin", "team_admin", "builder", "operator", "viewer", "auditor"].includes(subjectId!)) {
      throw badRequest("unknown role", { subject_id: subjectId });
    }
    const policy = await upsertToolPolicy(ctx, {
      orgId: principal.orgId,
      tool,
      connectionId: tool.connection_id,
      effect: body.effect,
      scope: body.scope,
      subjectId,
      reason: body.reason ?? null,
      createdBy: principal.userId,
    });
    auditFromRequest(ctx, {
      request,
      principal,
      action: "mcp.tool.policy.updated",
      resourceType: "mcp_tool",
      resourceId: tool.id,
      outcome: "success",
      detail: { effect: policy.effect, scope: policy.scope, subject_id: policy.subject_id },
    });
    return { ...policyView(policy), request_id: currentRequestId(request) };
  });

  // ---------------- Invoke (default deny + approval gate + ticketed mcp-hub call)
  app.post("/api/v1/mcp/tools/:toolId/invoke", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const params = parseInput(toolIdParams, request.params, "params");
    const body = parseInput(invokeSchema, request.body ?? {});
    const tool = await findTool(ctx, principal.orgId, params.toolId);
    if (!tool) throw notFound("mcp tool not found");
    const startedAt = Date.now();

    const visibleTeams = await teamIds(ctx, principal);
    const policies = await policiesForTool(ctx, principal.orgId, tool.id);
    const decision = resolvePolicyEffect(principal, policies, visibleTeams);

    // Role grant: the M4c permission key is part of the decision chain.
    const canUse = await hasPermission(ctx, principal, "mcp.tool.use");
    if (!canUse) {
      await recordDecision(ctx, principal, request, { tool, status: "denied", reason: "permission_missing" });
      auditFromRequest(ctx, {
        request,
        principal,
        action: "authz.denied",
        resourceType: "mcp_tool",
        resourceId: tool.id,
        outcome: "denied",
        detail: { permission: "mcp.tool.use", role: principal.role },
      });
      throw mcpDenied("tool use is not granted", { reason: "permission_missing", permission: "mcp.tool.use" });
    }

    // Team membership: a team-scoped connection is an ACL boundary for non-admins.
    if (
      tool.connection_team_id !== null &&
      principal.role !== "org_admin" &&
      !visibleTeams.includes(tool.connection_team_id)
    ) {
      await recordDecision(ctx, principal, request, { tool, status: "denied", reason: "team_scope" });
      auditFromRequest(ctx, {
        request,
        principal,
        action: "authz.denied",
        resourceType: "mcp_tool",
        resourceId: tool.id,
        outcome: "denied",
        detail: { reason: "team_scope", team_id: tool.connection_team_id },
      });
      throw mcpDenied("tool is scoped to another team", { reason: "team_scope" });
    }

    if (tool.state !== "active" || tool.connection_state !== "active") {
      await recordDecision(ctx, principal, request, { tool, status: "denied", reason: "tool_disabled" });
      throw mcpDenied("tool or connection is not active", {
        reason: tool.state !== "active" ? "tool_disabled" : "connection_disabled",
      });
    }

    if (decision.effect === "deny" || decision.effect === "none") {
      await recordDecision(ctx, principal, request, {
        tool,
        status: "denied",
        reason: decision.reason ?? "no_policy",
      });
      throw mcpDenied("tool invocation denied by policy", { reason: decision.reason ?? "no_policy" });
    }

    if (decision.effect === "ask") {
      const approvalId = await createPendingInvocationApproval(ctx, {
        orgId: principal.orgId,
        teamId: tool.connection_team_id,
        toolId: tool.id,
        toolName: tool.name,
        connectionId: tool.connection_id,
        requestedBy: principal.userId,
        requestId: invocationRequestId(request),
      });
      await recordDecision(ctx, principal, request, {
        tool,
        status: "approval_required",
        reason: "policy_ask",
        approvalId,
      });
      return reply.code(202).send({
        status: "approval_required",
        tool_id: tool.id,
        approval_id: approvalId,
        request_id: currentRequestId(request),
      });
    }

    // Write tools require an explicit approval record even when the policy allows the call.
    let approvalId: string | null = null;
    if (tool.access === "write") {
      approvalId = (await findApprovedInvocationApproval(ctx, principal.orgId, tool.id, principal.userId)) ?? null;
      if (!approvalId) {
        approvalId = await createPendingInvocationApproval(ctx, {
          orgId: principal.orgId,
          teamId: tool.connection_team_id,
          toolId: tool.id,
          toolName: tool.name,
          connectionId: tool.connection_id,
          requestedBy: principal.userId,
          requestId: invocationRequestId(request),
        });
        await recordDecision(ctx, principal, request, {
          tool,
          status: "approval_required",
          reason: "write_tool_requires_approval",
          approvalId,
        });
        throw approvalRequired("write tools require an approved invocation record", {
          reason: "write_tool_requires_approval",
          approval_id: approvalId,
        });
      }
    }

    // Data plane: short-lived ticket bound to org/connection/tool; client headers are never forwarded.
    let ticket: string;
    try {
      const slug = await orgSlug(ctx, principal.orgId);
      const signer = new McpTicketSigner(ctx.env);
      ticket = signer.issue({
        sub: principal.userId,
        org: principal.orgId,
        org_slug: slug,
        binding_id: tool.connection_id,
        server_id: tool.connection_id,
        server_version: tool.id,
        scope: [tool.name],
        ttl_seconds: 60,
      }).ticket;
    } catch {
      await recordDecision(ctx, principal, request, {
        tool,
        status: "error",
        reason: "ticket_signing_unavailable",
        latencyMs: Date.now() - startedAt,
        approvalId,
      });
      throw new ApiError({ code: "orchestrator_unavailable", status: 503, message: "mcp ticket signing key unavailable" });
    }

    let hubBody: unknown;
    try {
      const hub = await hubCall(
        ctx,
        "/internal/mcp/tools/invoke",
        {
          org_id: principal.orgId,
          connection_id: tool.connection_id,
          tool_id: tool.id,
          tool_name: tool.name,
          endpoint: tool.connection_endpoint,
          transport: tool.connection_transport,
          arguments: body.arguments ?? {},
        },
        { authorization: `Bearer ${ticket}`, "x-request-id": invocationRequestId(request) },
      );
      hubBody = hub.body;
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      await recordDecision(ctx, principal, request, {
        tool,
        status: "error",
        reason: "upstream_unavailable",
        latencyMs,
        approvalId,
      });
      if (error instanceof ApiError) throw error;
      throw upstreamUnavailable("mcp-hub unavailable");
    }

    const latencyMs = Date.now() - startedAt;
    await recordDecision(ctx, principal, request, { tool, status: "allowed", latencyMs, approvalId });
    return reply.code(200).send({
      status: "allowed",
      tool_id: tool.id,
      result: (hubBody as { result?: unknown } | null)?.result ?? hubBody ?? null,
      latency_ms: latencyMs,
      request_id: currentRequestId(request),
    });
  });
}

/** Exported for unit tests: the catalogue mapping keeps `read_only`/`destructive` fail-safe. */
export function catalogEntryOf(tool: {
  name: string;
  description?: string | null;
  input_schema?: Record<string, unknown>;
  access?: "read" | "write";
  risk?: "low" | "medium" | "high";
  read_only?: boolean;
  destructive?: boolean;
}): ToolCatalogEntry {
  const access = tool.access ?? (tool.read_only === true ? "read" : "write");
  return {
    name: tool.name,
    description: tool.description ?? null,
    inputSchema: tool.input_schema ?? {},
    access,
    risk: tool.risk ?? (tool.destructive === true || access === "write" ? "high" : "low"),
  };
}
