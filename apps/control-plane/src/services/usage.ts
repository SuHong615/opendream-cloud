// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import type { Principal } from "../types";
import type { DatabasePort } from "../db/port";
import { ApiError } from "../lib/errors";
import { randomId } from "../lib/crypto";
import { hasPermission } from "./authz";

/**
 * P0-M3 usage aggregation / cost attribution.
 *
 * Attribution invariant: every usage row is attributed to exactly one team. Rows with a NULL
 * `team_id` fall back to the tenant default team and are flagged `unattributed` so finance can
 * reconcile them later; the aggregate therefore always sums to 100%.
 */

export interface UsageRecordRow {
  id: string;
  user_id: string | null;
  workspace_id: string | null;
  team_id: string | null;
  model_id: string | null;
  tokens_input: number;
  tokens_output: number;
  tokens_reasoning: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  cost_usd: string | number;
  occurred_at: number;
}

export interface AttributedUsageRow extends UsageRecordRow {
  attributed_team_id: string;
  attributed_team_name: string;
  unattributed: boolean;
}

export interface UsageScope {
  kind: "org" | "team" | "self";
  teamIds: string[];
  userId: string;
}

export async function resolveUsageScope(ctx: AppContext, principal: Principal): Promise<UsageScope> {
  if (await hasPermission(ctx, principal, "usage.read.org")) {
    return { kind: "org", teamIds: [], userId: principal.userId };
  }
  if (await hasPermission(ctx, principal, "usage.read.team")) {
    const rows = await ctx.dbPort.all<{ team_id: string }>(
      "SELECT team_id FROM team_members WHERE org_id = ? AND user_id = ? AND role = 'team_admin'",
      [principal.orgId, principal.userId],
    );
    return { kind: "team", teamIds: rows.map((row) => row.team_id), userId: principal.userId };
  }
  return { kind: "self", teamIds: [], userId: principal.userId };
}

interface TeamInfo {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface AttributionContext {
  defaultTeamId: string;
  teams: Map<string, TeamInfo>;
}

export async function loadAttributionContext(ctx: AppContext, orgId: string): Promise<AttributionContext> {
  const rows = await ctx.dbPort.withTenant(orgId, (tx) =>
    tx.all<{ id: string; name: string; is_default: boolean | number }>("SELECT id, name, is_default FROM teams WHERE org_id = ?", [orgId]),
  );
  const teams = new Map<string, TeamInfo>();
  for (const row of rows) teams.set(row.id, { id: row.id, name: row.name, isDefault: Boolean(row.is_default) });
  const defaultTeam = rows.find((row) => Boolean(row.is_default));
  return { defaultTeamId: defaultTeam?.id ?? `default:${orgId}`, teams };
}

export function attributeUsageRow(row: UsageRecordRow, attribution: AttributionContext): AttributedUsageRow {
  const unattributed = row.team_id === null || row.team_id === "";
  let teamId: string;
  let teamName: string;
  if (unattributed) {
    teamId = attribution.defaultTeamId;
    teamName = attribution.teams.get(attribution.defaultTeamId)?.name ?? "Default";
  } else {
    teamId = row.team_id!;
    teamName = attribution.teams.get(teamId)?.name ?? teamId;
  }
  return { ...row, attributed_team_id: teamId, attributed_team_name: teamName, unattributed };
}

export async function loadUsageRows(
  ctx: AppContext,
  orgId: string,
  from: number,
  to: number,
  scope: UsageScope,
): Promise<UsageRecordRow[]> {
  const params: unknown[] = [orgId, from, to];
  let filter = "";
  if (scope.kind === "self") {
    filter = " AND user_id = ?";
    params.push(scope.userId);
  }
  return ctx.dbPort.withTenant(
    orgId,
    (tx) =>
      tx.all<UsageRecordRow>(
        `SELECT id, user_id, workspace_id, team_id, model_id, tokens_input, tokens_output, tokens_reasoning,
                tokens_cache_read, tokens_cache_write, cost_usd, occurred_at
           FROM usage_records WHERE org_id = ? AND occurred_at >= ? AND occurred_at <= ?${filter}
          ORDER BY occurred_at`,
        params,
      ),
    { userId: scope.userId },
  );
}

export function usageScopeFilter(rows: AttributedUsageRow[], scope: UsageScope): AttributedUsageRow[] {
  if (scope.kind === "org") return rows;
  if (scope.kind === "team") {
    const teams = new Set(scope.teamIds);
    return rows.filter((row) => teams.has(row.attributed_team_id) || row.user_id === scope.userId);
  }
  return rows.filter((row) => row.user_id === scope.userId);
}

export interface UsageAggregate {
  requests: number;
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
  cost: number;
}

export function emptyAggregate(): UsageAggregate {
  return { requests: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 };
}

export function accumulate(acc: UsageAggregate, row: UsageRecordRow): UsageAggregate {
  acc.requests += 1;
  acc.tokens.input += Number(row.tokens_input ?? 0);
  acc.tokens.output += Number(row.tokens_output ?? 0);
  acc.tokens.reasoning += Number(row.tokens_reasoning ?? 0);
  acc.tokens.cache.read += Number(row.tokens_cache_read ?? 0);
  acc.tokens.cache.write += Number(row.tokens_cache_write ?? 0);
  acc.cost += Number(row.cost_usd ?? 0);
  return acc;
}

export function summarize(rows: UsageRecordRow[]): UsageAggregate {
  return rows.reduce((acc, row) => accumulate(acc, row), emptyAggregate());
}

export type UsageGroupBy = "org" | "team" | "user" | "model" | "workspace" | "day" | "hour" | "none";

export interface UsageGroup {
  key: string;
  org_id?: string;
  team_id?: string;
  team_name?: string;
  user_id?: string;
  model_id?: string;
  workspace_id?: string;
  bucket?: string;
  unattributed?: boolean;
  requests: number;
  tokens: UsageAggregate["tokens"];
  cost_usd: string;
}

function utcBucketStart(occurredAt: number, groupBy: "day" | "hour"): number {
  const size = groupBy === "day" ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000;
  return Math.floor(occurredAt / size) * size;
}

function workspaceGroupId(row: AttributedUsageRow): string {
  return row.workspace_id?.trim() || "unattributed";
}

function usageGroupKey(row: AttributedUsageRow, groupBy: Exclude<UsageGroupBy, "org" | "none">): string {
  if (groupBy === "team") return `team:${row.attributed_team_id}`;
  if (groupBy === "user") return `user:${row.user_id ?? ""}`;
  if (groupBy === "model") return `model:${row.model_id ?? ""}`;
  if (groupBy === "workspace") return `workspace:${workspaceGroupId(row)}`;
  return `${groupBy}:${new Date(utcBucketStart(row.occurred_at, groupBy)).toISOString()}`;
}

export function groupUsage(
  rows: AttributedUsageRow[],
  groupBy: UsageGroupBy,
  users: Map<string, string>,
  orgId = "",
): UsageGroup[] {
  if (groupBy === "none") return [];
  if (groupBy === "org") {
    const agg = summarize(rows);
    return [{
      key: `org:${orgId}`,
      org_id: orgId,
      requests: agg.requests,
      tokens: agg.tokens,
      cost_usd: agg.cost.toFixed(6),
    }];
  }

  const groups = new Map<string, { group: UsageGroup; agg: UsageAggregate }>();
  for (const row of rows) {
    const key = usageGroupKey(row, groupBy);
    let entry = groups.get(key);
    if (!entry) {
      const base: UsageGroup = {
        key,
        requests: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost_usd: "0.000000",
      };
      if (groupBy === "team") {
        base.team_id = row.attributed_team_id;
        base.team_name = row.attributed_team_name;
        base.unattributed = row.unattributed;
      } else if (groupBy === "user") {
        base.user_id = row.user_id ?? "";
        base.team_id = row.attributed_team_id;
      } else if (groupBy === "model") {
        base.model_id = row.model_id ?? "";
      } else if (groupBy === "workspace") {
        base.workspace_id = workspaceGroupId(row);
        base.unattributed = base.workspace_id === "unattributed";
      } else {
        base.bucket = new Date(utcBucketStart(row.occurred_at, groupBy)).toISOString();
      }
      entry = { group: base, agg: emptyAggregate() };
      groups.set(key, entry);
    }
    accumulate(entry.agg, row);
    if (groupBy === "team") entry.group.unattributed = Boolean(entry.group.unattributed || row.unattributed);
  }
  return [...groups.values()]
    .map(({ group, agg }) => ({
      ...group,
      requests: agg.requests,
      tokens: agg.tokens,
      cost_usd: agg.cost.toFixed(6),
      ...(groupBy === "user" ? { email: users.get(group.user_id ?? "") ?? null } : {}),
    }))
    .sort((a, b) => Number(b.cost_usd) - Number(a.cost_usd) || b.requests - a.requests);
}

export async function loadUserEmails(ctx: AppContext, orgId: string, userIds: string[]): Promise<Map<string, string>> {
  if (userIds.length === 0) return new Map();
  const placeholders = userIds.map(() => "?").join(",");
  const rows = await ctx.dbPort.withTenant(
    orgId,
    (tx) => tx.all<{ id: string; email: string }>(`SELECT id, email FROM users WHERE id IN (${placeholders})`, userIds),
    { userId: undefined },
  );
  return new Map(rows.map((row) => [row.id, row.email]));
}

export interface BillingAttribution {
  totals: UsageAggregate;
  byTeam: Array<{ team_id: string; team_name: string; unattributed: boolean; requests: number; cost_usd: string }>;
  byUser: Array<{ user_id: string; email: string | null; requests: number; cost_usd: string }>;
  unattributed: { requests: number; cost_usd: string };
}

export async function billingAttribution(
  ctx: AppContext,
  orgId: string,
  rows: AttributedUsageRow[],
  scope: UsageScope,
): Promise<BillingAttribution> {
  const scoped = usageScopeFilter(rows, scope);
  const totals = summarize(scoped);
  const teams = new Map<string, { team_id: string; team_name: string; unattributed: boolean; agg: UsageAggregate }>();
  const users = new Map<string, UsageAggregate>();
  for (const row of scoped) {
    let team = teams.get(row.attributed_team_id);
    if (!team) {
      team = {
        team_id: row.attributed_team_id,
        team_name: row.attributed_team_name,
        unattributed: row.unattributed,
        agg: emptyAggregate(),
      };
      teams.set(row.attributed_team_id, team);
    }
    team.unattributed = team.unattributed || row.unattributed;
    accumulate(team.agg, row);
    const userKey = row.user_id ?? "";
    users.set(userKey, accumulate(users.get(userKey) ?? emptyAggregate(), row));
  }
  const userIds = [...users.keys()].filter((id) => id.length > 0);
  const emails = await loadUserEmails(ctx, orgId, userIds);
  const unattributedAgg = scoped
    .filter((row) => row.unattributed)
    .reduce((acc, row) => accumulate(acc, row), emptyAggregate());
  return {
    totals,
    byTeam: [...teams.values()]
      .map((team) => ({
        team_id: team.team_id,
        team_name: team.team_name,
        unattributed: team.unattributed,
        requests: team.agg.requests,
        cost_usd: team.agg.cost.toFixed(6),
      }))
      .sort((a, b) => Number(b.cost_usd) - Number(a.cost_usd)),
    byUser: [...users.entries()]
      .map(([userId, agg]) => ({
        user_id: userId,
        email: emails.get(userId) ?? null,
        requests: agg.requests,
        cost_usd: agg.cost.toFixed(6),
      }))
      .sort((a, b) => Number(b.cost_usd) - Number(a.cost_usd)),
    unattributed: { requests: unattributedAgg.requests, cost_usd: unattributedAgg.cost.toFixed(6) },
  };
}

export function serializeAggregate(agg: UsageAggregate) {
  return {
    requests: agg.requests,
    tokens: agg.tokens,
    cost_usd: agg.cost.toFixed(6),
  };
}

export async function countOrgUsage(db: DatabasePort, orgId: string): Promise<number> {
  const row = await db.get<{ c: number | string }>("SELECT COUNT(*) AS c FROM usage_records WHERE org_id = ?", [orgId]);
  return Number(row?.c ?? 0);
}

/**
 * Minimal runtime usage ingest (P0-M2.5).
 *
 * TODO(P0-M3): wire the external LiteLLM/OpenAI-compatible callback to this service once the
 * gateway callback contract lands. Until then `POST /api/v1/usage/ingest` is the real internal
 * write path and keeps every row attributable.
 */
export interface UsageIngestInput {
  org_id: string;
  request_id: string;
  team_id?: string | null;
  workspace_id?: string | null;
  user_id?: string | null;
  api_key_id?: string | null;
  provider_id?: string | null;
  model_id?: string | null;
  litellm_alias?: string | null;
  tokens_input?: number;
  tokens_output?: number;
  tokens_reasoning?: number;
  tokens_cache_read?: number;
  tokens_cache_write?: number;
  cost_usd?: string | number;
  currency?: string;
  latency_ms?: number | null;
  status?: string;
  error_code?: string | null;
  occurred_at?: number;
}

export interface UsageIngestResult {
  id: string;
  org_id: string;
  request_id: string;
  team_id: string;
  unattributed: boolean;
  duplicate: boolean;
}

interface ExistingUsageRow {
  id: string;
  org_id: string;
  team_id: string | null;
  unattributed: number | boolean | null;
}

async function resolveTeamId(db: DatabasePort, input: UsageIngestInput): Promise<{ teamId: string; unattributed: boolean }> {
  if (input.team_id) {
    const team = await db.get<{ id: string }>(
      "SELECT id FROM teams WHERE org_id = ? AND id = ?",
      [input.org_id, input.team_id],
    );
    if (!team) {
      throw new ApiError({
        code: "validation_failed",
        status: 400,
        message: "team_id does not belong to org_id",
        details: { field: "team_id", reason: "team_org_mismatch" },
      });
    }
    if (input.workspace_id) {
      const workspace = await db.get<{ id: string; team_id: string | null }>(
        "SELECT id, team_id FROM workspaces WHERE org_id = ? AND id = ? AND deleted_at IS NULL",
        [input.org_id, input.workspace_id],
      );
      if (!workspace) {
        throw new ApiError({
          code: "validation_failed",
          status: 400,
          message: "workspace_id does not belong to org_id",
          details: { field: "workspace_id", reason: "workspace_org_mismatch" },
        });
      }
      if (workspace.team_id && workspace.team_id !== input.team_id) {
        throw new ApiError({
          code: "validation_failed",
          status: 400,
          message: "team_id does not match the workspace team",
          details: { field: "team_id", reason: "attribution_mismatch" },
        });
      }
    }
    return { teamId: team.id, unattributed: false };
  }

  if (input.workspace_id) {
    const workspace = await db.get<{ id: string; team_id: string | null }>(
      "SELECT id, team_id FROM workspaces WHERE org_id = ? AND id = ? AND deleted_at IS NULL",
      [input.org_id, input.workspace_id],
    );
    if (!workspace) {
      throw new ApiError({
        code: "validation_failed",
        status: 400,
        message: "workspace_id does not belong to org_id",
        details: { field: "workspace_id", reason: "workspace_org_mismatch" },
      });
    }
    if (workspace.team_id) return { teamId: workspace.team_id, unattributed: false };
  }

  const fallback = await db.get<{ id: string }>(
    "SELECT id FROM teams WHERE org_id = ? ORDER BY is_default DESC, created_at ASC LIMIT 1",
    [input.org_id],
  );
  if (!fallback) {
    throw new ApiError({
      code: "validation_failed",
      status: 400,
      message: "organization has no team to attribute usage",
      details: { field: "org_id", reason: "org_team_missing" },
    });
  }
  return { teamId: fallback.id, unattributed: true };
}

export interface UsageQueryRow {
  user_id: string | null;
  workspace_id: string | null;
  model_id: string | null;
  tokens_input: number;
  tokens_output: number;
  tokens_reasoning: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  cost_usd: string;
  occurred_at: number;
}

export async function queryUsage(
  db: DatabasePort,
  input: { orgId: string; from: number; to: number },
): Promise<UsageQueryRow[]> {
  return db.all<UsageQueryRow>(
    `SELECT user_id, workspace_id, model_id, tokens_input, tokens_output, tokens_reasoning,
            tokens_cache_read, tokens_cache_write, cost_usd, occurred_at
       FROM usage_records
      WHERE org_id = ? AND occurred_at >= ? AND occurred_at <= ?`,
    [input.orgId, input.from, input.to],
  );
}

export async function ingestUsage(db: DatabasePort, input: UsageIngestInput): Promise<UsageIngestResult> {
  const existing = await db.get<ExistingUsageRow>(
    "SELECT id, org_id, team_id, unattributed FROM usage_records WHERE request_id = ?",
    [input.request_id],
  );
  if (input.team_id && input.workspace_id) {
    await resolveTeamId(db, input);
  }
  if (existing) {
    if (existing.org_id !== input.org_id) {
      throw new ApiError({
        code: "conflict",
        status: 409,
        message: "request_id already ingested for another organization",
        details: { field: "request_id", reason: "idempotency_conflict" },
      });
    }
    let teamId = existing.team_id;
    let unattributed = existing.unattributed === true || existing.unattributed === 1;
    if (!teamId) {
      const attribution = await resolveTeamId(db, input);
      teamId = attribution.teamId;
      unattributed = attribution.unattributed;
      await db.run(
        "UPDATE usage_records SET team_id = ?, unattributed = ? WHERE id = ?",
        [teamId, unattributed ? 1 : 0, existing.id],
      );
    }
    return {
      id: existing.id,
      org_id: existing.org_id,
      request_id: input.request_id,
      team_id: teamId,
      unattributed,
      duplicate: true,
    };
  }

  const attribution = await resolveTeamId(db, input);
  const id = randomId();
  const now = Date.now();
  const occurredAt = input.occurred_at ?? now;
  await db.run(
    `INSERT INTO usage_records (
       id, org_id, user_id, workspace_id, team_id, unattributed, api_key_id, provider_id, model_id,
       litellm_alias, request_id, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read,
       tokens_cache_write, cost_usd, currency, latency_ms, status, error_code, occurred_at, ingested_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.org_id,
      input.user_id ?? null,
      input.workspace_id ?? null,
      attribution.teamId,
      attribution.unattributed ? 1 : 0,
      input.api_key_id ?? null,
      input.provider_id ?? null,
      input.model_id ?? null,
      input.litellm_alias ?? null,
      input.request_id,
      input.tokens_input ?? 0,
      input.tokens_output ?? 0,
      input.tokens_reasoning ?? 0,
      input.tokens_cache_read ?? 0,
      input.tokens_cache_write ?? 0,
      String(input.cost_usd ?? "0"),
      input.currency ?? "USD",
      input.latency_ms ?? null,
      input.status ?? "success",
      input.error_code ?? null,
      occurredAt,
      now,
    ],
  );
  return {
    id,
    org_id: input.org_id,
    request_id: input.request_id,
    team_id: attribution.teamId,
    unattributed: attribution.unattributed,
    duplicate: false,
  };
}