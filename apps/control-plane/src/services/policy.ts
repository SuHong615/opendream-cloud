// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { DatabasePort } from "../db/port";
import type { Principal } from "../types";
import { canonicalRole } from "../lib/permissions";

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
  priority: number;
}

export interface ResolvedPolicy {
  policyId: string | null;
  defaultModelId: string | null;
  allowedModelIds: Set<string>;
  enforcement: string;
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

function specificity(rule: RuleRow): number {
  switch (rule.subject_type) {
    case "org":
      return 1;
    case "role":
      return 2;
    case "team":
      return 3;
    case "user":
      return 3;
    default:
      return 0;
  }
}

function ruleMatches(rule: RuleRow, principal: Principal): boolean {
  switch (rule.subject_type) {
    case "org":
      return true;
    case "role":
      return canonicalRole(rule.subject_role ?? "") === principal.role;
    case "user":
      return rule.subject_id === principal.userId;
    case "team":
      // Team-scoped rules are resolved by M2 (Team is not a security boundary in M1).
      return false;
    default:
      return false;
  }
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

export async function resolvePolicy(db: DatabasePort, principal: Principal): Promise<ResolvedPolicy> {
  const models = await listEnabledModels(db, principal.orgId);
  const policy = await db.get<{ id: string; default_model_id: string | null; enforcement: string }>(
    "SELECT id, default_model_id, enforcement FROM model_policies WHERE org_id = ? AND is_default = 1 AND enforcement != 'off' LIMIT 1",
    [principal.orgId],
  );
  const rules = policy
    ? await db.all<RuleRow>(
        `SELECT effect, subject_type, subject_id, subject_role, model_id, provider_id, priority
         FROM model_policy_rules WHERE policy_id = ? AND subject_type IN ('org','role','user','team')`,
        [policy.id],
      )
    : [];
  const allowedModelIds = new Set<string>();
  for (const model of models) {
    const matching = rules
      .filter((rule) => {
        if (!ruleMatches(rule, principal)) return false;
        if (rule.model_id !== null && rule.model_id !== model.id) return false;
        if (rule.provider_id !== null && rule.provider_id !== model.provider_id) return false;
        return true;
      })
      .sort((a, b) => specificity(a) - specificity(b) || a.priority - b.priority);
    const decision = matching.at(-1)?.effect ?? "allow";
    if (decision === "allow") allowedModelIds.add(model.id);
  }
  return {
    policyId: policy?.id ?? null,
    defaultModelId: policy?.default_model_id ?? models.find((m) => allowedModelIds.has(m.id))?.id ?? null,
    allowedModelIds,
    enforcement: policy?.enforcement ?? "enforce",
  };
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
