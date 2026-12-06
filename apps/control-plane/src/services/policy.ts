// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { DatabasePort } from "../db/port";
import type { Principal } from "../types";
import { canonicalRole, type TenantRole } from "../lib/permissions";

export interface ModelRow {
  id: string;
  org_id: string | null;
  provider_id: string;
  provider_model_id: string;
  display_name: string;
  litellm_alias: string;
  context_window: number;
  max_output: number;
  capabilities: unknown;
  input_price_per_1m: string | null;
  output_price_per_1m: string | null;
  enabled: number;
  health: string;
}

interface RuleRow {
  effect: "allow" | "deny";
  subject_type: "user" | "team" | "role" | "org";
  subject_id: string | null;
  subject_role: string | null;
  model_id: string | null;
  provider_id: string | null;
  limits: unknown;
  priority: number;
  policy_id: string;
  policy_team_id: string | null;
}

interface PolicyHeaderRow {
  id: string;
  team_id: string | null;
  default_model_id: string | null;
  is_default: number | boolean;
  enforcement: string;
  cost_budget_usd: string | null;
}

export interface PolicyLimits {
  rpm?: number;
  tpm?: number;
  daily_usd?: number;
  [key: string]: number | undefined;
}

export type PolicyScope = "tenant" | "team" | "role" | "user";

export interface PolicySubject {
  orgId: string;
  userId: string;
  role: TenantRole;
  teamIds: string[];
}

export interface ResolvedPolicy {
  policyId: string | null;
  policyIds: string[];
  defaultModelId: string | null;
  allowedModelIds: Set<string>;
  deniedModelIds: Set<string>;
  enforcement: string;
  budgetUsd: number | null;
  limits: PolicyLimits;
  matchedScope: PolicyScope | null;
}

export function jsonArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function jsonObject<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

/** Scope precedence: tenant default < team < role < user (later wins unless a deny exists). */
function ruleScope(rule: RuleRow): PolicyScope {
  switch (rule.subject_type) {
    case "user":
      return "user";
    case "role":
      return "role";
    case "team":
      return "team";
    default:
      return rule.policy_team_id !== null ? "team" : "tenant";
  }
}

const SCOPE_RANK: Readonly<Record<PolicyScope, number>> = { tenant: 0, team: 1, role: 2, user: 3 };

function ruleMatches(rule: RuleRow, subject: PolicySubject): boolean {
  switch (rule.subject_type) {
    case "org":
      return true;
    case "role":
      return canonicalRole(rule.subject_role ?? "") === subject.role;
    case "user":
      return rule.subject_id === subject.userId;
    case "team":
      if (rule.subject_id !== null) return subject.teamIds.includes(rule.subject_id);
      return rule.policy_team_id !== null && subject.teamIds.includes(rule.policy_team_id);
    default:
      return false;
  }
}

function policyVisible(policy: PolicyHeaderRow, subject: PolicySubject): boolean {
  if (policy.team_id === null) return true;
  return subject.teamIds.includes(policy.team_id);
}

export async function listEnabledModels(db: DatabasePort, orgId: string): Promise<ModelRow[]> {
  return db.all<ModelRow>(
    `SELECT id, org_id, provider_id, provider_model_id, display_name, litellm_alias, context_window, max_output,
      capabilities, input_price_per_1m, output_price_per_1m, enabled, health
     FROM models WHERE enabled = 1 AND (org_id IS NULL OR org_id = ?)
     ORDER BY display_name`,
    [orgId],
  );
}

export async function loadPolicySubject(
  db: DatabasePort,
  orgId: string,
  userId: string,
  role: string,
  overrideTeamId?: string | null,
): Promise<PolicySubject> {
  const teamIds = overrideTeamId
    ? [overrideTeamId]
    : (
        await db.withTenant(
          orgId,
          (tx) => tx.all<{ team_id: string }>("SELECT team_id FROM team_members WHERE org_id = ? AND user_id = ?", [orgId, userId]),
          { userId },
        )
      ).map((row) => row.team_id);
  return { orgId, userId, role: canonicalRole(role) ?? "viewer", teamIds };
}

/**
 * Resolve the effective model policy for a subject.
 *
 * Resolution: matching rules are ranked tenant default < team < role < user. A deny at any
 * matched layer wins over an allow (frozen DATA-MODEL §3.3), and within a layer a lower numeric
 * priority wins. Preview and runtime call the same function.
 */
export async function resolvePolicyForSubject(db: DatabasePort, subject: PolicySubject): Promise<ResolvedPolicy> {
  const models = await listEnabledModels(db, subject.orgId);
  const policies = await db.withTenant(
    subject.orgId,
    (tx) =>
      tx.all<PolicyHeaderRow>(
        `SELECT id, team_id, default_model_id, is_default, enforcement, cost_budget_usd
           FROM model_policies WHERE org_id = ? AND enforcement != 'off'
          ORDER BY is_default DESC, created_at`,
        [subject.orgId],
      ),
    { userId: subject.userId },
  );
  const visiblePolicies = policies.filter((policy) => policyVisible(policy, subject));
  const visibleIds = new Set(visiblePolicies.map((policy) => policy.id));
  const rules = (
    visibleIds.size === 0
      ? []
      : await db.withTenant(
          subject.orgId,
          (tx) =>
            tx.all<RuleRow>(
              `SELECT effect, subject_type, subject_id, subject_role, model_id, provider_id, limits, priority,
                      policy_id, (SELECT team_id FROM model_policies p WHERE p.id = r.policy_id) AS policy_team_id
                 FROM model_policy_rules r WHERE org_id = ?`,
              [subject.orgId],
            ),
          { userId: subject.userId },
        )
  ).filter((rule) => visibleIds.has(rule.policy_id));

  const matching = rules
    .filter((rule) => ruleMatches(rule, subject))
    .sort((a, b) => SCOPE_RANK[ruleScope(a)] - SCOPE_RANK[ruleScope(b)] || a.priority - b.priority);

  const allowedModelIds = new Set<string>();
  const deniedModelIds = new Set<string>();
  for (const model of models) {
    const forModel = matching.filter((rule) => {
      if (rule.model_id !== null && rule.model_id !== model.id) return false;
      if (rule.provider_id !== null && rule.provider_id !== model.provider_id) return false;
      return true;
    });
    // Frozen rule: deny wins over allow across matched layers.
    if (forModel.some((rule) => rule.effect === "deny")) {
      deniedModelIds.add(model.id);
    } else {
      allowedModelIds.add(model.id);
    }
  }

  const defaultPolicy =
    visiblePolicies.find((policy) => policy.team_id !== null && subject.teamIds.includes(policy.team_id) && policy.default_model_id) ??
    visiblePolicies.find((policy) => Boolean(policy.is_default)) ??
    visiblePolicies[0] ??
    null;

  const tenantPolicy = visiblePolicies.find((policy) => Boolean(policy.is_default)) ?? null;
  const teamPolicy =
    visiblePolicies.find(
      (policy) => policy.team_id !== null && subject.teamIds.includes(policy.team_id) && policy.cost_budget_usd !== null,
    ) ?? null;
  const budgetPolicy = teamPolicy ?? tenantPolicy;
  const budgetUsd = budgetPolicy?.cost_budget_usd ? Number(budgetPolicy.cost_budget_usd) : null;

  const limits: PolicyLimits = {};
  for (const rule of matching) {
    const values = jsonObject<Record<string, unknown>>(rule.limits, {});
    for (const [key, value] of Object.entries(values)) {
      if (typeof value === "number") limits[key] = value;
    }
  }

  let defaultModelId = defaultPolicy?.default_model_id ?? models.find((model) => allowedModelIds.has(model.id))?.id ?? null;
  if (defaultModelId && !allowedModelIds.has(defaultModelId)) {
    defaultModelId = models.find((model) => allowedModelIds.has(model.id))?.id ?? null;
  }
  const matchedScope = matching.length > 0 ? ruleScope(matching[matching.length - 1]!) : null;
  return {
    policyId: defaultPolicy?.id ?? null,
    policyIds: visiblePolicies.map((policy) => policy.id),
    defaultModelId,
    allowedModelIds,
    deniedModelIds,
    enforcement: defaultPolicy?.enforcement ?? "enforce",
    budgetUsd,
    limits,
    matchedScope,
  };
}

export async function resolvePolicy(db: DatabasePort, principal: Principal): Promise<ResolvedPolicy> {
  const subject = await loadPolicySubject(db, principal.orgId, principal.userId, principal.role);
  return resolvePolicyForSubject(db, subject);
}

export function serializeModel(model: ModelRow, allowed: boolean) {
  return {
    id: model.id,
    org_id: model.org_id,
    provider_id: model.provider_id,
    provider_model_id: model.provider_model_id,
    display_name: model.display_name,
    litellm_alias: model.litellm_alias,
    context_window: model.context_window,
    max_output: model.max_output,
    capabilities: jsonArray(model.capabilities),
    input_price_per_1m: model.input_price_per_1m,
    output_price_per_1m: model.output_price_per_1m,
    enabled: model.enabled === 1,
    health: model.health,
    allowed,
  };
}

export interface PolicyRuleInput {
  effect: "allow" | "deny";
  subject_type: "user" | "team" | "role" | "org";
  subject_id?: string | null;
  subject_role?: string | null;
  model_id?: string | null;
  provider_id?: string | null;
  limits?: Record<string, unknown>;
  priority?: number;
}

export async function serializePolicy(
  db: DatabasePort,
  row: {
    id: string;
    org_id: string;
    team_id?: string | null;
    name: string;
    description: string | null;
    default_model_id: string | null;
    is_default: number;
    enforcement: string;
    cost_budget_usd: string | null;
    created_at: number;
    updated_at: number;
  },
) {
  const rules = (
    await db.all<{
      effect: string;
      subject_type: string;
      subject_id: string | null;
      subject_role: string | null;
      model_id: string | null;
      provider_id: string | null;
      limits: unknown;
      priority: number;
    }>(
      `SELECT effect, subject_type, subject_id, subject_role, model_id, provider_id, limits, priority
       FROM model_policy_rules WHERE policy_id = ? ORDER BY priority, created_at`,
      [row.id],
    )
  ).map((rule) => ({
    effect: rule.effect,
    subject_type: rule.subject_type,
    subject_id: rule.subject_id,
    subject_role: rule.subject_role,
    model_id: rule.model_id,
    provider_id: rule.provider_id,
    limits: jsonObject<Record<string, unknown> | null>(rule.limits, null),
    priority: rule.priority,
  }));
  return {
    id: row.id,
    org_id: row.org_id,
    team_id: row.team_id ?? null,
    name: row.name,
    description: row.description,
    default_model_id: row.default_model_id,
    is_default: row.is_default === 1,
    enforcement: row.enforcement,
    cost_budget_usd: row.cost_budget_usd,
    rules,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

export interface PolicyPreview {
  resolved: {
    policy_id: string | null;
    policy_ids: string[];
    default_model_id: string | null;
    allowed_model_ids: string[];
    denied_model_ids: string[];
    enforcement: string;
    budget_usd: number | null;
    limits: PolicyLimits;
    matched_scope: PolicyScope | null;
  };
}

export function serializePreview(resolved: ResolvedPolicy): PolicyPreview {
  return {
    resolved: {
      policy_id: resolved.policyId,
      policy_ids: resolved.policyIds,
      default_model_id: resolved.defaultModelId,
      allowed_model_ids: [...resolved.allowedModelIds].sort(),
      denied_model_ids: [...resolved.deniedModelIds].sort(),
      enforcement: resolved.enforcement,
      budget_usd: resolved.budgetUsd,
      limits: resolved.limits,
      matched_scope: resolved.matchedScope,
    },
  };
}
