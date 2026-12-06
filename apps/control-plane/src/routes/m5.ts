// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import type { DatabasePort } from "../db/port";
import { ApiError } from "../lib/errors";
import { randomId } from "../lib/crypto";
import { currentRequestId, parseInput, requireCsrf, requireSession } from "./shared";
import { auditFromRequest } from "../services/audit";
import { requirePermission } from "../services/authz";
import { ensureUser, findUserByEmail, teamRoleForOrgRole } from "../services/identity";
import { canonicalRole } from "../lib/permissions";
import type { Principal } from "../types";

const ORG_ROLE_INPUT = z.enum(["org_admin", "team_admin", "builder", "operator", "viewer", "auditor"]);

interface OrgQuota {
  workspaces: number;
  members: number;
  budget_usd: number;
  mcp_servers: number;
}

function requireOrgAccess(principal: Principal, orgId: string): void {
  if (principal.orgId !== orgId) throw new ApiError({ code: "not_found", status: 404, message: "organization not found" });
}

async function quotaOf(ctx: AppContext, orgId: string): Promise<OrgQuota> {
  const row = await ctx.dbPort.get<{ workspaces: number; members: number; budget_usd: number | string; mcp_servers: number }>(
    "SELECT workspaces, members, budget_usd, mcp_servers FROM org_quotas WHERE org_id = ?",
    [orgId],
  );
  return row
    ? { workspaces: row.workspaces, members: row.members, budget_usd: Number(row.budget_usd), mcp_servers: row.mcp_servers }
    : { workspaces: 10, members: 50, budget_usd: 100, mcp_servers: 20 };
}

async function saveQuota(ctx: AppContext, orgId: string, quota: OrgQuota): Promise<void> {
  await ctx.dbPort.run(
    `INSERT INTO org_quotas (org_id, workspaces, members, budget_usd, mcp_servers, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(org_id) DO UPDATE SET workspaces = excluded.workspaces, members = excluded.members,
       budget_usd = excluded.budget_usd, mcp_servers = excluded.mcp_servers, updated_at = excluded.updated_at`,
    [orgId, quota.workspaces, quota.members, quota.budget_usd, quota.mcp_servers, Date.now()],
  );
}

/** New org members join the org default team; Team is P0-mandatory but not a security boundary. */
async function addToDefaultTeam(tx: DatabasePort, orgId: string, userId: string, role: string): Promise<void> {
  const teamId = await tx.get<{ id: string }>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE LIMIT 1", [orgId]);
  if (!teamId) return;
  const teamRole = teamRoleForOrgRole(role);
  await tx.run(
    `INSERT INTO team_members (id, org_id, team_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (team_id, user_id) DO NOTHING`,
    [randomId(), orgId, teamId.id, userId, teamRole, Date.now()],
  );
}

async function addMember(
  ctx: AppContext,
  orgId: string,
  email: string,
  role: "org_admin" | "team_admin" | "builder" | "operator" | "viewer" | "auditor",
  invitedBy: string,
): Promise<{ id: string; member_id: string; user_id: string; email: string; role: string }> {
  const now = Date.now();
  const memberId = randomId();
  const normalized = email.trim().toLowerCase();
  const canonical = canonicalRole(role) ?? "viewer";
  const userId = await ctx.dbPort.withTenant(orgId, async (tx) => {
    const id = await ensureUser(tx, { email: normalized, displayName: normalized.split("@")[0], now });
    const membership = await tx.get<{ id: string }>("SELECT id FROM memberships WHERE org_id = ? AND user_id = ?", [orgId, id]);
    if (membership) throw new ApiError({ code: "conflict", status: 409, message: "member already exists" });
    await tx.run(
      "INSERT INTO memberships (id, org_id, user_id, role, status, invited_by, invited_at, joined_at, created_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)",
      [memberId, orgId, id, canonical, invitedBy, now, now, now],
    );
    await addToDefaultTeam(tx, orgId, id, canonical);
    return id;
  });
  return { id: memberId, member_id: memberId, user_id: userId, email: normalized, role: canonical };
}

function maskText(text: string): string {
  return text.slice(0, 200);
}

export function registerM5Routes(app: FastifyInstance, ctx: AppContext): void {
  // ---------------- memory / experience 门面（代理 memory-service，不在本地存数据）
  // 公开路径：/api/v1/memories*、/api/v1/experiences*；上游 mem0 数据面 /v1/memories* 不对外暴露。
  const proxyMemory = async (request: FastifyRequest, reply: { code: (n: number) => { send: (b?: unknown) => unknown } }, upstreamPath: string) => {
    let principal: Principal;
    try {
      principal = await requireSession(ctx, request);
    } catch {
      const auth = typeof request.headers.authorization === "string" ? request.headers.authorization : "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!token || token !== ctx.env.MEMORY_API_KEY) throw new ApiError({ code: "unauthorized", status: 401, message: "authentication required" });
      principal = {
        kind: "session",
        orgId: typeof request.headers["x-oc-org-id"] === "string" ? request.headers["x-oc-org-id"] : "local-memory-org",
        userId: "memory-api-key",
        role: "viewer",
        scopes: ["*"],
      } as Principal;
    }
    const write = !["GET", "HEAD"].includes(request.method);
    if (write) requireCsrf(request, principal);
    const url = new URL(request.url, "http://control-plane.local");
    if (url.pathname.split("/").filter(Boolean).some((segment) => ["internal", "_debug", "metrics", "admin"].includes(segment.toLowerCase()))) {
      throw new ApiError({ code: "not_found", status: 404, message: "route not exposed by control-plane facade" });
    }
    const headers: Record<string, string> = {
      "x-oc-org-id": principal.orgId,
      "x-oc-user-id": principal.userId,
      "x-oc-roles": principal.role,
      "x-request-id": currentRequestId(request),
    };
    if (ctx.env.MEMORY_API_KEY) headers.authorization = `Bearer ${ctx.env.MEMORY_API_KEY}`;
    if (write) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await fetch(`${ctx.env.MEMORY_URL.replace(/\/+$/u, "")}${upstreamPath}${url.search}`, {
        method: request.method,
        headers,
        body: write ? JSON.stringify(request.body ?? {}) : undefined,
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new ApiError({ code: "upstream_error", status: 502, message: "memory service unavailable" });
    }
    if (write) {
      try {
        auditFromRequest(ctx, {
          request,
          principal,
          action: `memory.proxy.${request.method.toLowerCase()}`,
          resourceType: "memory",
          resourceId: null,
          outcome: response.status < 400 ? "success" : "error",
          detail: { path: request.url, status: response.status, upstream_service: "memory-service" },
        });
      } catch (error) {
        console.error("memory proxy audit failed", error);
      }
    }
    if (response.status === 204) return reply.code(204).send();
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (body && Array.isArray(body.results) && request.method === "POST" && !url.pathname.endsWith("/search")) {
      const first = body.results[0] as Record<string, unknown> | undefined;
      if (first?.id !== undefined) {
        body.id ??= first.id;
        body.memory_id ??= first.id;
      }
    }
    return reply.code(response.status).send(body);
  };

  const memoryProxyRoutes = (prefix: string, upstreamBase: string) => {
    const handler = async (request: FastifyRequest, reply: { code: (n: number) => { send: (b?: unknown) => unknown } }) => {
      const url = new URL(request.url, "http://control-plane.local");
      const suffix = url.pathname.slice(prefix.length);
      return proxyMemory(request, reply, `${upstreamBase}${suffix}`);
    };
    for (const method of ["GET", "POST", "PATCH", "PUT", "DELETE"] as const) {
      app.route({ method, url: prefix, handler });
      app.route({ method, url: `${prefix}/*`, handler });
    }
  };
  memoryProxyRoutes("/api/v1/memories", "/v1/memories");
  memoryProxyRoutes("/api/v1/experiences", "/api/v1/experiences");

  const probeService = async (name: string, url: string | undefined) => {
    if (!url) return { name, status: "degraded" as const };
    try {
      const response = await fetch(`${url.replace(/\/+$/u, "")}/healthz`, { signal: AbortSignal.timeout(1000) });
      return { name, status: response.ok ? ("ok" as const) : ("degraded" as const) };
    } catch {
      return { name, status: "degraded" as const };
    }
  };

  const overview = async (request: FastifyRequest) => {
    const principal = await requireSession(ctx, request);
    const range = String((request.query as { range?: string }).range ?? "24h");
    if (!["1h", "6h", "24h", "7d"].includes(range)) throw new ApiError({ code: "validation_failed", status: 400, message: "invalid range" });
    const windowMs = range === "1h" ? 3_600_000 : range === "6h" ? 21_600_000 : range === "7d" ? 604_800_000 : 86_400_000;
    const since = Date.now() - windowMs;
    const workspaces = await ctx.dbPort.get<{ total: number | string; ready: number | string | null }>(
      "SELECT COUNT(*) AS total, SUM(CASE WHEN state = 'ready' THEN 1 ELSE 0 END) AS ready FROM workspaces WHERE org_id = ? AND deleted_at IS NULL",
      [principal.orgId],
    );
    const usage = await ctx.dbPort.get<{ tokens: number | string; cost: number | string; errors: number | string; requests: number | string }>(
      `SELECT COALESCE(SUM(tokens_input + tokens_output), 0) AS tokens,
              COALESCE(SUM(CAST(cost_usd AS REAL)), 0) AS cost,
              COALESCE(SUM(CASE WHEN status != 'success' THEN 1 ELSE 0 END), 0) AS errors,
              COUNT(*) AS requests
       FROM usage_records WHERE org_id = ? AND occurred_at >= ?`,
      [principal.orgId, since],
    );
    const mcpCalls = await ctx.dbPort.get<{ total: number | string; denied: number | string }>(
      "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status = 'denied' THEN 1 ELSE 0 END), 0) AS denied FROM mcp_call_logs WHERE org_id = ? AND created_at >= ?",
      [principal.orgId, since],
    );
    const evalRuns = await ctx.dbPort.get<{ total: number | string }>(
      "SELECT COUNT(*) AS total FROM audit_logs WHERE org_id = ? AND action LIKE 'eval.%' AND created_at >= ?",
      [principal.orgId, since],
    );
    const services = await Promise.all([
      Promise.resolve({ name: "control-plane", status: "ok" as const }),
      probeService("mcp-hub", ctx.env.MCP_HUB_URL),
      probeService("workflow-engine", ctx.env.WORKFLOW_URL),
      probeService("digital-human", ctx.env.DIGITAL_HUMAN_URL),
      probeService("eval-center", ctx.env.EVAL_CENTER_URL),
      probeService("app-center", ctx.env.APP_CENTER_URL),
      probeService("agentcore", ctx.env.AGENTCORE_URL),
      probeService("harness", ctx.env.HARNESS_URL),
      probeService("agentloop", ctx.env.AGENTLOOP_URL),
      probeService("command-center", ctx.env.COMMAND_CENTER_URL),
    ]);
    return {
      range,
      qps: 0,
      workspaces: { total: Number(workspaces?.total ?? 0), ready: Number(workspaces?.ready ?? 0) },
      usage: {
        tokens: Number(usage?.tokens ?? 0),
        cost_usd: Number(usage?.cost ?? 0),
        errors: Number(usage?.errors ?? 0),
        requests: Number(usage?.requests ?? 0),
      },
      mcp: { calls: Number(mcpCalls?.total ?? 0), denied: Number(mcpCalls?.denied ?? 0) },
      eval: { runs: Number(evalRuns?.total ?? 0) },
      services,
      degraded: services.some((service) => service.status !== "ok"),
      request_id: currentRequestId(request),
    };
  };
  app.get("/api/v1/observability/overview", overview);
  app.get("/api/v1/observability/timeseries", async (request) => {
    const principal = await requireSession(ctx, request);
    const query = request.query as { metric?: string; window?: string; range?: string; step?: string };
    const metric = query.metric ?? "tokens";
    if (!["requests", "tokens", "cost", "runs"].includes(metric)) throw new ApiError({ code: "validation_failed", status: 400, message: "invalid metric" });
    const window = query.window ?? query.range ?? "24h";
    if (!["1h", "6h", "24h", "7d"].includes(window)) throw new ApiError({ code: "validation_failed", status: 400, message: "invalid window" });
    const hours = window === "1h" ? 1 : window === "6h" ? 6 : window === "7d" ? 168 : 24;
    const now = Math.floor(Date.now() / 1000);
    const since = (now - hours * 3600) * 1000;
    const bucketSeconds = 3600;
    const rows =
      metric === "runs"
        ? await ctx.dbPort.all<{ bucket: number | string; value: number | string }>(
            "SELECT CAST(created_at / 3600000 AS BIGINT) * 3600 AS bucket, COUNT(*) AS value FROM audit_logs WHERE org_id = ? AND action LIKE 'eval.%' AND created_at >= ? GROUP BY bucket ORDER BY bucket",
            [principal.orgId, since],
          )
        : await ctx.dbPort.all<{ bucket: number | string; value: number | string }>(
            metric === "cost"
              ? "SELECT CAST(occurred_at / 3600000 AS BIGINT) * 3600 AS bucket, COALESCE(SUM(CAST(cost_usd AS REAL)), 0) AS value FROM usage_records WHERE org_id = ? AND occurred_at >= ? GROUP BY bucket ORDER BY bucket"
              : metric === "requests"
                ? "SELECT CAST(occurred_at / 3600000 AS BIGINT) * 3600 AS bucket, COUNT(*) AS value FROM usage_records WHERE org_id = ? AND occurred_at >= ? GROUP BY bucket ORDER BY bucket"
                : "SELECT CAST(occurred_at / 3600000 AS BIGINT) * 3600 AS bucket, COALESCE(SUM(tokens_input + tokens_output), 0) AS value FROM usage_records WHERE org_id = ? AND occurred_at >= ? GROUP BY bucket ORDER BY bucket",
            [principal.orgId, since],
          );
    const byBucket = new Map(rows.map((row) => [Number(row.bucket), Number(row.value)]));
    const points = Array.from({ length: hours }, (_, index) => {
      const timestamp = now - (hours - 1 - index) * bucketSeconds;
      return { timestamp, value: byBucket.get(timestamp) ?? 0 };
    });
    return { metric, window, step: bucketSeconds, points, items: points, request_id: currentRequestId(request) };
  });

  // ---------------- org members / quotas
  const orgRoutes = (base: string) => {
    app.get(`${base}/:orgId/members`, async (request) => {
      const principal = await requireSession(ctx, request);
      const { orgId } = request.params as { orgId: string };
      requireOrgAccess(principal, orgId);
      const items = await currentMembers(orgId);
      return { items, members: items };
    });
    app.post(`${base}/:orgId/members`, async (request, reply) => {
      const principal = await requireSession(ctx, request);
      requireCsrf(request, principal);
      const { orgId } = request.params as { orgId: string };
      requireOrgAccess(principal, orgId);
      await requirePermission(ctx, request, principal, "member.invite", { type: "org", id: orgId });
      const body = parseInput(z.object({ email: z.string().email(), role: ORG_ROLE_INPUT.default("builder") }), request.body ?? {}, "body");
      const created = await addMember(ctx, orgId, body.email, body.role ?? "builder", principal.userId);
      return reply.code(201).send(created);
    });
    app.patch(`${base}/:orgId/members/:memberId`, async (request) => {
      const principal = await requireSession(ctx, request);
      requireCsrf(request, principal);
      const { orgId, memberId } = request.params as { orgId: string; memberId: string };
      requireOrgAccess(principal, orgId);
      await requirePermission(ctx, request, principal, "role.assign", { type: "org_member", id: memberId });
      const body = parseInput(z.object({ role: ORG_ROLE_INPUT }), request.body ?? {}, "body");
      const result = await ctx.dbPort.withTenant(orgId, async (tx) => {
        const member = await tx.get<{ user_id: string; role: string }>("SELECT user_id, role FROM memberships WHERE id = ? AND org_id = ?", [memberId, orgId]);
        if (!member) throw new ApiError({ code: "not_found", status: 404, message: "member not found" });
        if (canonicalRole(member.role) === "org_admin" && body.role !== "org_admin") {
          const owners = await tx.get<{ c: number }>("SELECT COUNT(*) AS c FROM memberships WHERE org_id = ? AND role IN ('owner','org_admin') AND status = 'active'", [orgId]);
          if (Number(owners?.c ?? 0) <= 1) throw new ApiError({ code: "conflict", status: 409, message: "cannot demote last org_admin" });
        }
        await tx.run("UPDATE memberships SET role = ? WHERE id = ?", [body.role, memberId]);
        // Role (downward) change invalidates the target's existing sessions.
        await tx.run("UPDATE sessions SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL", [
          Date.now(),
          orgId,
          member.user_id,
        ]);
        return { id: memberId, member_id: memberId, user_id: member.user_id, role: body.role };
      });
      return result;
    });
    app.delete(`${base}/:orgId/members/:memberId`, async (request, reply) => {
      const principal = await requireSession(ctx, request);
      requireCsrf(request, principal);
      const { orgId, memberId } = request.params as { orgId: string; memberId: string };
      requireOrgAccess(principal, orgId);
      await requirePermission(ctx, request, principal, "member.remove", { type: "org_member", id: memberId });
      await ctx.dbPort.withTenant(orgId, async (tx) => {
        const member = await tx.get<{ user_id: string; role: string }>("SELECT user_id, role FROM memberships WHERE id = ? AND org_id = ?", [memberId, orgId]);
        if (!member) throw new ApiError({ code: "not_found", status: 404, message: "member not found" });
        if (canonicalRole(member.role) === "org_admin" || member.user_id === principal.userId) {
          const owners = await tx.get<{ c: number }>("SELECT COUNT(*) AS c FROM memberships WHERE org_id = ? AND role IN ('owner','org_admin') AND status = 'active'", [orgId]);
          if (Number(owners?.c ?? 0) <= 1) throw new ApiError({ code: "conflict", status: 409, message: "cannot remove last org_admin" });
        }
        await tx.run("DELETE FROM memberships WHERE id = ?", [memberId]);
        await tx.run("UPDATE sessions SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL", [
          Date.now(),
          orgId,
          member.user_id,
        ]);
      });
      return reply.code(204).send();
    });
    app.get(`${base}/:orgId/quotas`, async (request) => {
      const principal = await requireSession(ctx, request);
      const { orgId } = request.params as { orgId: string };
      requireOrgAccess(principal, orgId);
      return quotaOf(ctx, orgId);
    });
    app.put(`${base}/:orgId/quotas`, async (request) => {
      const principal = await requireSession(ctx, request);
      requireCsrf(request, principal);
      const { orgId } = request.params as { orgId: string };
      requireOrgAccess(principal, orgId);
      await requirePermission(ctx, request, principal, "quota.manage", { type: "org", id: orgId });
      const body = parseInput(
        z.object({
          workspaces: z.number().int().min(0).optional(),
          members: z.number().int().min(0).optional(),
          budget_usd: z.number().min(0).optional(),
          mcp_servers: z.number().int().min(0).optional(),
        }),
        request.body ?? {},
        "body",
      );
      const next = { ...(await quotaOf(ctx, orgId)), ...body };
      await saveQuota(ctx, orgId, next);
      return next;
    });
  };
  orgRoutes("/api/v1/orgs");
  orgRoutes("/api/v1/organizations");

  const currentMembers = async (orgId: string) =>
    (
      await ctx.dbPort.all<{ id: string; user_id: string; role: string; status: string; email: string; display_name: string }>(
        "SELECT m.id, m.user_id, m.role, m.status, u.email, u.display_name FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? ORDER BY m.created_at",
        [orgId],
      )
    ).map((row) => ({ ...row, member_id: row.id }));

  app.get("/api/v1/organizations/current/members", async (request) => {
    const principal = await requireSession(ctx, request);
    const items = await currentMembers(principal.orgId);
    return { items, members: items };
  });

  app.post("/api/v1/organizations/current/members", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "member.invite", { type: "org", id: principal.orgId });
    const body = parseInput(z.object({ email: z.string().email(), role: ORG_ROLE_INPUT.default("builder") }), request.body ?? {}, "body");
    const created = await addMember(ctx, principal.orgId, body.email, body.role ?? "builder", principal.userId);
    auditFromRequest(ctx, { request, principal, action: "org.member.add", resourceType: "org_member", resourceId: created.id, outcome: "success", detail: { email: body.email, role: created.role } });
    return reply.code(201).send(created);
  });

  app.patch("/api/v1/organizations/current/members/:memberId", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "role.assign", { type: "org_member", id: (request.params as { memberId?: string }).memberId ?? null });
    const { memberId } = request.params as { memberId: string };
    const body = parseInput(z.object({ role: ORG_ROLE_INPUT }), request.body ?? {}, "body");
    const result = await ctx.dbPort.withTenant(principal.orgId, async (tx) => {
      const member = await tx.get<{ user_id: string; role: string }>("SELECT user_id, role FROM memberships WHERE id = ? AND org_id = ?", [memberId, principal.orgId]);
      if (!member) throw new ApiError({ code: "not_found", status: 404, message: "member not found" });
      if (canonicalRole(member.role) === "org_admin" && body.role !== "org_admin") {
        const owners = await tx.get<{ c: number }>("SELECT COUNT(*) AS c FROM memberships WHERE org_id = ? AND role IN ('owner','org_admin') AND status = 'active'", [principal.orgId]);
        if (Number(owners?.c ?? 0) <= 1) throw new ApiError({ code: "conflict", status: 409, message: "cannot demote last org_admin" });
      }
      await tx.run("UPDATE memberships SET role = ? WHERE id = ?", [body.role, memberId]);
      await tx.run("UPDATE sessions SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL", [
        Date.now(),
        principal.orgId,
        member.user_id,
      ]);
      return { id: memberId, member_id: memberId, user_id: member.user_id, role: body.role };
    });
    auditFromRequest(ctx, { request, principal, action: "org.member.update", resourceType: "org_member", resourceId: memberId, outcome: "success", detail: { role: body.role } });
    return result;
  });

  app.delete("/api/v1/organizations/current/members/:memberId", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "member.remove", { type: "org_member", id: (request.params as { memberId?: string }).memberId ?? null });
    const { memberId } = request.params as { memberId: string };
    await ctx.dbPort.withTenant(principal.orgId, async (tx) => {
      const member = await tx.get<{ user_id: string; role: string }>("SELECT user_id, role FROM memberships WHERE id = ? AND org_id = ?", [memberId, principal.orgId]);
      if (!member) throw new ApiError({ code: "not_found", status: 404, message: "member not found" });
      if (canonicalRole(member.role) === "org_admin" || member.user_id === principal.userId) {
        const owners = await tx.get<{ c: number }>("SELECT COUNT(*) AS c FROM memberships WHERE org_id = ? AND role IN ('owner','org_admin') AND status = 'active'", [principal.orgId]);
        if (Number(owners?.c ?? 0) <= 1) throw new ApiError({ code: "conflict", status: 409, message: "cannot remove last org_admin" });
      }
      await tx.run("DELETE FROM memberships WHERE id = ?", [memberId]);
      await tx.run("UPDATE sessions SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL", [
        Date.now(),
        principal.orgId,
        member.user_id,
      ]);
    });
    auditFromRequest(ctx, { request, principal, action: "org.member.remove", resourceType: "org_member", resourceId: memberId, outcome: "success" });
    return reply.code(204).send();
  });

  app.get("/api/v1/organizations/current/quotas", async (request) => {
    const principal = await requireSession(ctx, request);
    return quotaOf(ctx, principal.orgId);
  });

  app.put("/api/v1/organizations/current/quotas", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "quota.manage", { type: "org", id: principal.orgId });
    const body = parseInput(
      z.object({
        workspaces: z.number().int().min(0).optional(),
        members: z.number().int().min(0).optional(),
        budget_usd: z.number().min(0).optional(),
        mcp_servers: z.number().int().min(0).optional(),
      }),
      request.body ?? {},
      "body",
    );
    const next = { ...(await quotaOf(ctx, principal.orgId)), ...body };
    await saveQuota(ctx, principal.orgId, next);
    auditFromRequest(ctx, { request, principal, action: "org.quotas.update", resourceType: "org_quotas", resourceId: principal.orgId, outcome: "success", detail: next });
    return next;
  });

  app.get("/api/v1/organizations/current", async (request) => {
    const principal = await requireSession(ctx, request);
    const org = await ctx.dbPort.get<{ id: string; slug: string; name: string }>("SELECT id, slug, name FROM orgs WHERE id = ?", [principal.orgId]);
    const quotas = await quotaOf(ctx, principal.orgId);
    const workspaceCount = await ctx.dbPort.get<{ c: number | string }>("SELECT COUNT(*) AS c FROM workspaces WHERE org_id = ? AND deleted_at IS NULL", [principal.orgId]);
    const memberCount = await ctx.dbPort.get<{ c: number | string }>("SELECT COUNT(*) AS c FROM memberships WHERE org_id = ? AND status = 'active'", [principal.orgId]);
    const mcpCount = await ctx.dbPort.get<{ c: number | string }>("SELECT COUNT(DISTINCT server_id) AS c FROM mcp_call_logs WHERE org_id = ?", [principal.orgId]);
    const spend = await ctx.dbPort.get<{ c: number | string }>("SELECT COALESCE(SUM(CAST(cost_usd AS REAL)), 0) AS c FROM usage_records WHERE org_id = ?", [principal.orgId]);
    return {
      organization: org ?? { id: principal.orgId, slug: principal.orgId, name: "Organization" },
      quotas,
      usage: {
        workspaces: Number(workspaceCount?.c ?? 0),
        members: Number(memberCount?.c ?? 0),
        mcp_servers: Number(mcpCount?.c ?? 0),
        model_spend_usd: Number(spend?.c ?? 0),
      },
    };
  });

  void maskText;
}
