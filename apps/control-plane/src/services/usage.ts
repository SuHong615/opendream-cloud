// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import type { Principal } from "../types";
import type { DatabasePort } from "../db/port";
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

export type UsageGroupBy = "team" | "user" | "model";

export interface UsageGroup {
  key: string;
  team_id?: string;
  team_name?: string;
  user_id?: string;
  model_id?: string;
  unattributed?: boolean;
  requests: number;
  tokens: UsageAggregate["tokens"];
  cost_usd: string;
}

export function groupUsage(rows: AttributedUsageRow[], groupBy: UsageGroupBy, users: Map<string, string>): UsageGroup[] {
  const groups = new Map<string, { group: UsageGroup; agg: UsageAggregate }>();
  for (const row of rows) {
    const key =
      groupBy === "team"
        ? `team:${row.attributed_team_id}`
        : groupBy === "user"
          ? `user:${row.user_id ?? ""}`
          : `model:${row.model_id ?? ""}`;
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
      } else {
        base.model_id = row.model_id ?? "";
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
