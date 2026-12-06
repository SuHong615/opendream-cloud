// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import { ApiError, forbidden } from "../lib/errors";
import { auditFromRequest } from "../services/audit";
import { hasPermission } from "../services/authz";
import {
  attributeUsageRow,
  billingAttribution,
  groupUsage,
  loadAttributionContext,
  loadUsageRows,
  loadUserEmails,
  resolveUsageScope,
  serializeAggregate,
  summarize,
  usageScopeFilter,
  type UsageGroupBy,
} from "../services/usage";
import { currentRequestId, parseInput, requireAnyPrincipal, requireScope } from "./shared";

function parseRange(fromInput: string | undefined, toInput: string | undefined): { from: number; to: number } {
  const from = fromInput ? Date.parse(fromInput) : Date.now() - 24 * 60 * 60 * 1000;
  const to = toInput ? Date.parse(toInput) : Date.now();
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    throw new ApiError({ code: "validation_failed", message: "invalid from/to timestamp" });
  }
  return { from, to };
}

function utcMonthStart(now = new Date()): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
}

export function registerUsageRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get("/api/v1/usage", async (request) => {
    const principal = await requireAnyPrincipal(ctx, request);
    requireScope(principal, "usage:read");
    const query = parseInput(
      z.object({
        from: z.string().optional(),
        to: z.string().optional(),
        group_by: z.enum(["user", "workspace", "model", "team", "day", "hour", "none"]).optional(),
        workspace_id: z.string().optional(),
        user_id: z.string().optional(),
        model_id: z.string().optional(),
        include_total: z.enum(["true", "false"]).optional(),
      }),
      request.query ?? {},
      "query",
    );
    const { from, to } = parseRange(query.from, query.to);
    const scope = await resolveUsageScope(ctx, principal);
    const attribution = await loadAttributionContext(ctx, principal.orgId);
    const rows = await loadUsageRows(ctx, principal.orgId, from, to, scope);
    const attributed = rows.map((row) => attributeUsageRow(row, attribution));
    const filtered = usageScopeFilter(attributed, scope).filter((row) => {
      if (query.workspace_id && row.workspace_id !== query.workspace_id) return false;
      if (query.user_id && row.user_id !== query.user_id) return false;
      if (query.model_id && row.model_id !== query.model_id) return false;
      return true;
    });
    const summary = summarize(filtered);
    const groupBy = query.group_by === "team" || query.group_by === "user" || query.group_by === "model" ? (query.group_by as UsageGroupBy) : null;
    const emails = groupBy === "user" ? await loadUserEmails(ctx, principal.orgId, [...new Set(filtered.map((row) => row.user_id).filter((id): id is string => Boolean(id)))]) : new Map();
    const unattributedRows = filtered.filter((row) => row.unattributed);
    return {
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      group_by: query.group_by ?? "none",
      currency: "USD",
      scope: { kind: scope.kind, team_ids: scope.teamIds },
      summary: serializeAggregate(summary),
      items: groupBy ? groupUsage(filtered, groupBy, emails) : [],
      attribution: {
        unattributed_requests: unattributedRows.reduce((count, row) => count + 1, 0),
        unattributed_cost_usd: unattributedRows.reduce((cost, row) => cost + Number(row.cost_usd ?? 0), 0).toFixed(6),
        default_team_id: attribution.defaultTeamId,
      },
      next_cursor: null,
      request_id: currentRequestId(request),
    };
  });

  app.get("/api/v1/billing/attribution", async (request) => {
    const principal = await requireAnyPrincipal(ctx, request);
    requireScope(principal, "usage:read");
    const canReadOrg = await hasPermission(ctx, principal, "usage.read.org");
    const canReadTeam = await hasPermission(ctx, principal, "usage.read.team");
    if (!canReadOrg && !canReadTeam) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "authz.denied",
        resourceType: "billing_attribution",
        resourceId: principal.orgId,
        outcome: "denied",
        detail: { permission: "usage.read.team", role: principal.role },
      });
      throw forbidden("usage.read.team or usage.read.org required", { permission: "usage.read.org" });
    }
    const query = parseInput(
      z.object({ from: z.string().optional(), to: z.string().optional(), month: z.string().regex(/^\d{4}-\d{2}$/u).optional() }),
      request.query ?? {},
      "query",
    );
    const now = new Date();
    const monthStart = query.month
      ? Date.UTC(Number(query.month.slice(0, 4)), Number(query.month.slice(5, 7)) - 1, 1)
      : utcMonthStart(now);
    const monthEnd = query.month
      ? Date.UTC(Number(query.month.slice(0, 4)), Number(query.month.slice(5, 7)), 1) - 1
      : Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - 1;
    const { from, to } = parseRange(query.from ?? new Date(monthStart).toISOString(), query.to ?? new Date(monthEnd).toISOString());
    const scope = await resolveUsageScope(ctx, principal);
    const attribution = await loadAttributionContext(ctx, principal.orgId);
    const rows = await loadUsageRows(ctx, principal.orgId, from, to, scope);
    const attributed = rows.map((row) => attributeUsageRow(row, attribution));
    const report = await billingAttribution(ctx, principal.orgId, attributed, scope);
    const monthLabel = new Date(monthStart).toISOString().slice(0, 7);
    return {
      period: { month: monthLabel, from: new Date(from).toISOString(), to: new Date(to).toISOString() },
      org_id: principal.orgId,
      currency: "USD",
      scope: { kind: scope.kind, team_ids: scope.teamIds },
      totals: serializeAggregate(report.totals),
      by_org: [
        {
          org_id: principal.orgId,
          requests: report.totals.requests,
          cost_usd: report.totals.cost.toFixed(6),
        },
      ],
      by_team: report.byTeam,
      by_user: report.byUser,
      unattributed: report.unattributed,
      request_id: currentRequestId(request),
    };
  });
}
