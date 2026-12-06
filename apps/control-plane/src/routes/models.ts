// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import type { DatabasePort } from "../db/port";
import type { Principal } from "../types";
import { randomId } from "../lib/crypto";
import { decryptSecret, encryptSecret, maskSecret, secretKeyFor } from "../lib/secret-box";
import { parseJson } from "../lib/http";
import { badRequest, conflict, notFound } from "../lib/errors";
import { auditFromRequest } from "../services/audit";
import { listEnabledModels, jsonArray, loadPolicySubject, resolvePolicy, resolvePolicyForSubject, serializeModel, serializePolicy, serializePreview, type PolicyRuleInput } from "../services/policy";
import { MODEL_PROVIDER_PRESETS, dbKind, effectiveKind, findPreset } from "../services/model-presets";
import { writeOpencodeConfig, previewOpencodeConfig } from "../services/opencode-config";
import { currentRequestId, parseInput, requireCsrf, requireSession } from "./shared";
import { hasPermission, requirePermission } from "../services/authz";
import { canonicalRole } from "../lib/permissions";
import { countActiveOrgMembers, findActiveOrgMembership, findTeam, isTeamMember, listTeamIdsForUser } from "../repositories/teams";
import { countActiveWorkspaces } from "../repositories/workspaces";

const providerKind = z.string().min(1).max(32);

const createProviderSchema = z
  .object({
    name: z.string().min(1).max(120),
    kind: providerKind,
    base_url: z.string().url(),
    region: z.string().max(64).optional(),
    api_key: z.string().min(1).max(4096).optional(),
    credentials: z.object({ api_key: z.string().min(1), extra: z.record(z.string()).optional() }).optional(),
    models: z.array(z.string().min(1).max(200)).max(500).optional(),
    default_model: z.string().min(1).max(200).optional(),
    preset_id: z.string().min(1).max(64).optional(),
    enabled: z.boolean().optional(),
    team_id: z.string().uuid().nullish(),
    visibility: z.enum(["platform", "org", "team"]).optional(),
  });

const updateProviderSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  base_url: z.string().url().optional(),
  region: z.string().max(64).nullish(),
  api_key: z.string().max(4096).optional(),
  models: z.array(z.string().min(1).max(200)).max(500).optional(),
  default_model: z.string().min(1).max(200).nullish(),
  preset_id: z.string().min(1).max(64).nullish(),
  enabled: z.boolean().optional(),
  team_id: z.string().uuid().nullish(),
  visibility: z.enum(["platform", "org", "team"]).optional(),
});

const ruleSchema = z.object({
  effect: z.enum(["allow", "deny"]),
  subject_type: z.enum(["user", "team", "role", "org"]),
  subject_id: z.string().uuid().nullish(),
  subject_role: z.enum(["org_admin", "team_admin", "builder", "operator", "viewer", "auditor"]).nullish(),
  model_id: z.string().uuid().nullish(),
  provider_id: z.string().uuid().nullish(),
  limits: z.record(z.unknown()).nullish(),
  priority: z.number().int().min(0).max(1000).optional(),
});

const createPolicySchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(500).optional(),
  default_model_id: z.string().uuid().nullish(),
  is_default: z.boolean().optional(),
  enforcement: z.enum(["enforce", "warn", "off"]).optional(),
  cost_budget_usd: z.string().optional(),
  team_id: z.string().uuid().nullish(),
  rules: z.array(ruleSchema).max(200),
});

const replacePolicySchema = createPolicySchema.partial().extend({
  rules: z.array(ruleSchema).max(200).optional(),
});

interface ProviderRow {
  id: string;
  org_id: string | null;
  name: string;
  kind: string;
  base_url: string;
  region: string | null;
  credential_ref: string | null;
  enabled: number;
  health: string;
  last_check_at: number | null;
  settings: string | null;
  api_key_cipher: string | null;
  default_model_id: string | null;
  is_active: number;
  preset_id: string | null;
  models_synced_at: number | null;
  team_id: string | null;
  visibility: string;
  created_at: number;
  updated_at: number;
}

interface ProviderModelRow {
  id: string;
  org_id: string | null;
  provider_id: string;
  provider_model_id: string;
  display_name: string;
  enabled: number;
  health: string;
}

interface PolicyRow {
  id: string;
  org_id: string;
  name: string;
  description: string | null;
  default_model_id: string | null;
  is_default: number;
  enforcement: string;
  cost_budget_usd: string | null;
  team_id: string | null;
  created_at: number;
  updated_at: number;
}

async function modelsOfProvider(db: DatabasePort, providerId: string): Promise<ProviderModelRow[]> {
  return db.all<ProviderModelRow>(
    "SELECT id, org_id, provider_id, provider_model_id, display_name, enabled, health FROM models WHERE provider_id = ? ORDER BY display_name",
    [providerId],
  );
}

async function providerRow(db: DatabasePort, providerId: string): Promise<ProviderRow | undefined> {
  return (await db.get<ProviderRow>("SELECT * FROM model_providers WHERE id = ?", [providerId])) ?? undefined;
}

async function requireAccessibleProvider(ctx: AppContext, principal: Principal, providerId: string): Promise<ProviderRow> {
  const row = await providerRow(ctx.dbPort, providerId);
  if (!row || (row.org_id !== null && row.org_id !== principal.orgId)) {
    throw notFound("Model provider not found");
  }
  // P0-M3: team-level providers are only visible to that team (org_admin sees the tenant).
  if (row.visibility === "team" && row.team_id && canonicalRole(principal.role) !== "org_admin") {
    if (!(await isTeamMember(ctx, principal.orgId, row.team_id, principal.userId))) {
      throw notFound("Model provider not found");
    }
  }
  return row;
}

function healthOut(health: string): string {
  return health === "down" ? "unhealthy" : health;
}

async function serializeProvider(ctx: AppContext, row: ProviderRow, isActive = row.is_active === 1): Promise<Record<string, unknown>> {
  const secret = secretKeyFor(ctx.env);
  const plaintext = decryptSecret(secret, row.api_key_cipher);
  const models = await modelsOfProvider(ctx.dbPort, row.id);
  const defaultModel = row.default_model_id ? models.find((model) => model.id === row.default_model_id) : undefined;
  return {
    id: row.id,
    org_id: row.org_id,
    name: row.name,
    kind: effectiveKind(row),
    base_url: row.base_url,
    region: row.region,
    enabled: row.enabled === 1,
    is_active: isActive,
    health: healthOut(row.health),
    last_check_at: row.last_check_at ? new Date(row.last_check_at).toISOString() : null,
    models_count: models.length,
    default_model_id: row.default_model_id,
    default_model: defaultModel?.provider_model_id ?? null,
    api_key_masked: maskSecret(plaintext),
    preset_id: row.preset_id,
    models_synced_at: row.models_synced_at ? new Date(row.models_synced_at).toISOString() : null,
    has_credential: row.api_key_cipher !== null || row.credential_ref !== null,
    team_id: row.team_id ?? null,
    visibility: row.visibility ?? (row.org_id === null ? "platform" : row.team_id ? "team" : "org"),
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

async function policyRow(db: DatabasePort, orgId: string, policyId: string): Promise<PolicyRow> {
  const row = await db.get<PolicyRow>("SELECT * FROM model_policies WHERE id = ? AND org_id = ?", [policyId, orgId]);
  if (!row) throw notFound("Model policy not found");
  return row;
}

async function replacePolicyRules(db: DatabasePort, policyId: string, orgId: string, rules: PolicyRuleInput[]): Promise<void> {
  const now = Date.now();
  await db.run("DELETE FROM model_policy_rules WHERE policy_id = ?", [policyId]);
  for (const rule of rules) {
    await db.run(
      `INSERT INTO model_policy_rules (id, org_id, policy_id, effect, subject_type, subject_id, subject_role,
        model_id, provider_id, limits, priority, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        randomId(),
        orgId,
        policyId,
        rule.effect,
        rule.subject_type,
        rule.subject_id ?? null,
        rule.subject_role ?? null,
        rule.model_id ?? null,
        rule.provider_id ?? null,
        rule.limits ? JSON.stringify(rule.limits) : null,
        rule.priority ?? 100,
        now,
      ],
    );
  }
}

async function refreshConfig(ctx: AppContext, orgId: string): Promise<void> {
  await writeOpencodeConfig(ctx, orgId);
}

function aliasFor(providerId: string, modelId: string): string {
  return `${providerId.replace(/-/g, "").slice(0, 8)}/${modelId}`;
}

/** 按 model id 列表 upsert（保留已有 display_name；新模型 display 用 id）。 */
async function upsertProviderModels(
  db: DatabasePort,
  provider: ProviderRow,
  modelIds: string[],
  orgId: string,
): Promise<ProviderModelRow[]> {
  const now = Date.now();
  for (const modelId of modelIds) {
    const existing = await db.get<ProviderModelRow>(
      "SELECT id, org_id, provider_id, provider_model_id, display_name, enabled, health FROM models WHERE provider_id = ? AND provider_model_id = ?",
      [provider.id, modelId],
    );
    if (existing) {
      await db.run("UPDATE models SET enabled = 1, health = 'healthy' WHERE id = ?", [existing.id]);
      continue;
    }
    await db.run(
      `INSERT INTO models (id, org_id, provider_id, provider_model_id, display_name, litellm_alias,
        context_window, max_output, capabilities, enabled, health, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, '[]', 1, 'healthy', ?)`,
      [randomId(), provider.org_id ?? null, provider.id, modelId, modelId, aliasFor(provider.id, modelId), now],
    );
  }
  void orgId;
  return modelsOfProvider(db, provider.id);
}

async function setDefaultModel(
  db: DatabasePort,
  provider: ProviderRow,
  modelRef: string | null | undefined,
  orgId: string,
): Promise<void> {
  if (modelRef === undefined) return;
  if (modelRef === null || modelRef.trim() === "") {
    await db.run("UPDATE model_providers SET default_model_id = NULL, updated_at = ? WHERE id = ?", [Date.now(), provider.id]);
    return;
  }
  const models = await modelsOfProvider(db, provider.id);
  const model = models.find((item) => item.id === modelRef || item.provider_model_id === modelRef);
  if (!model) throw badRequest("default_model not found in provider models", { default_model: modelRef });
  await db.run("UPDATE model_providers SET default_model_id = ?, updated_at = ? WHERE id = ?", [model.id, Date.now(), provider.id]);
  void orgId;
}

async function updateDefaultPolicy(db: DatabasePort, principal: Principal, defaultModelRowId: string | null): Promise<void> {
  if (!defaultModelRowId) return;
  const now = Date.now();
  const policy = await db.get<{ id: string }>(
    "SELECT id FROM model_policies WHERE org_id = ? AND is_default = 1 AND enforcement != 'off' LIMIT 1",
    [principal.orgId],
  );
  if (policy) {
    await db.run("UPDATE model_policies SET default_model_id = ?, version = version + 1, updated_at = ? WHERE id = ?", [
      defaultModelRowId,
      now,
      policy.id,
    ]);
    return;
  }
  await db.run(
    `INSERT INTO model_policies (id, org_id, name, description, default_model_id, is_default, enforcement, version, created_by, created_at, updated_at)
     VALUES (?, ?, 'Default', 'Auto-created by model provider activation', ?, 1, 'enforce', 1, ?, ?, ?)`,
    [randomId(), principal.orgId, defaultModelRowId, principal.userId, now, now],
  );
}

interface TestResult {
  ok: boolean;
  latency_ms: number;
  models: Array<{ id: string; name: string }>;
  request_id: string;
  error_code?: string;
  message?: string;
}

async function testProvider(
  ctx: AppContext,
  request: FastifyRequest,
  provider: ProviderRow,
  mode: "test" | "sync",
  requestedOrgId: string,
): Promise<TestResult> {
  const requestId = currentRequestId(request);
  const secret = secretKeyFor(ctx.env);
  const apiKey = decryptSecret(secret, provider.api_key_cipher);
  const started = Date.now();
  const markDown = () => ctx.dbPort.run("UPDATE model_providers SET health = 'down', last_check_at = ? WHERE id = ?", [Date.now(), provider.id]);
  if (!apiKey) {
    await markDown();
    return { ok: false, latency_ms: 0, models: [], request_id: requestId, error_code: "missing_api_key", message: "provider has no stored api key" };
  }
  const url = `${provider.base_url.replace(/\/+$/u, "")}/models`;
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
      signal: AbortSignal.timeout(ctx.env.MODEL_PROVIDER_TEST_TIMEOUT_MS),
    });
    const latency = Date.now() - started;
    if (!response.ok) {
      await markDown();
      return {
        ok: false,
        latency_ms: latency,
        models: [],
        request_id: requestId,
        error_code: `http_${response.status}`,
        message: `provider returned HTTP ${response.status}`,
      };
    }
    const payload = (await response.json().catch(() => null)) as unknown;
    const rawList = Array.isArray(payload)
      ? payload
      : payload && typeof payload === "object" && Array.isArray((payload as { data?: unknown }).data)
        ? ((payload as { data: unknown[] }).data)
        : null;
    if (!rawList) {
      await markDown();
      return { ok: false, latency_ms: latency, models: [], request_id: requestId, error_code: "invalid_response", message: "expected OpenAI-compatible {data:[...]}" };
    }
    const models = rawList
      .map((item) => {
        if (typeof item === "string") return { id: item, name: item };
        if (item && typeof item === "object") {
          const record = item as { id?: unknown; name?: unknown };
          if (typeof record.id === "string" && record.id.length > 0) {
            return { id: record.id, name: typeof record.name === "string" ? record.name : record.id };
          }
        }
        return undefined;
      })
      .filter((item): item is { id: string; name: string } => item !== undefined);
    if (models.length === 0) {
      await markDown();
      return { ok: false, latency_ms: latency, models: [], request_id: requestId, error_code: "no_models", message: "provider returned no models" };
    }
    const now = Date.now();
    await upsertProviderModels(ctx.dbPort, provider, models.map((model) => model.id), requestedOrgId);
    await ctx.dbPort.run("UPDATE model_providers SET health = 'healthy', last_check_at = ?, models_synced_at = ?, updated_at = ? WHERE id = ?", [
      now,
      now,
      now,
      provider.id,
    ]);
    const refreshed = await providerRow(ctx.dbPort, provider.id);
    if (refreshed && !refreshed.default_model_id) {
      const first = (await modelsOfProvider(ctx.dbPort, provider.id))[0];
      if (first) await setDefaultModel(ctx.dbPort, refreshed, first.id, requestedOrgId);
    }
    await refreshConfig(ctx, requestedOrgId);
    void mode;
    return { ok: true, latency_ms: latency, models, request_id: requestId };
  } catch (error) {
    const latency = Date.now() - started;
    await markDown();
    const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      ok: false,
      latency_ms: latency,
      models: [],
      request_id: requestId,
      error_code: isTimeout ? "timeout" : "network_error",
      message: isTimeout ? "provider request timed out" : error instanceof Error ? error.message : String(error),
    };
  }
}

function normalizeKind(kind: string, presetId: string | undefined): { kind: string; presetId: string | null } {
  const preset = findPreset(presetId) ?? findPreset(kind);
  return {
    kind: dbKind(preset?.kind ?? kind),
    presetId: presetId ?? preset?.id ?? null,
  };
}

export function registerModelRoutes(app: FastifyInstance, ctx: AppContext): void {
  // ---------------- presets（G4 model-center）
  app.get("/api/v1/model-provider-presets", async (request) => {
    await requireSession(ctx, request);
    return { items: MODEL_PROVIDER_PRESETS, request_id: currentRequestId(request) };
  });

  // ---------------- providers
  app.get("/api/v1/model-providers", async (request) => {
    const principal = await requireSession(ctx, request);
    const rows = await ctx.dbPort.all<ProviderRow>(
      "SELECT * FROM model_providers WHERE (org_id IS NULL OR org_id = ?) ORDER BY is_active DESC, created_at",
      [principal.orgId],
    );
    // Team-level providers are visible only to that team; org_admin sees the tenant.
    const teamIds = canonicalRole(principal.role) === "org_admin" ? null : new Set(await listTeamIdsForUser(ctx, principal.orgId, principal.userId));
    const visibleRows = rows.filter((row) => {
      if (row.visibility === "team" && row.team_id) return teamIds === null || teamIds.has(row.team_id);
      return true;
    });
    // 组织内已有激活 provider 时，全局 seed provider 不再展示为 active（保持"列表内唯一 active"）
    const hasOrgActive = visibleRows.some((row) => row.org_id !== null && row.is_active === 1);
    const items = await Promise.all(
      visibleRows.map((row) => serializeProvider(ctx, row, row.is_active === 1 && (row.org_id !== null || !hasOrgActive))),
    );
    return { items, next_cursor: null, request_id: currentRequestId(request) };
  });

  app.post("/api/v1/model-providers", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "model.credential.manage", { type: "model_provider" });
    const body = parseInput(createProviderSchema, request.body ?? {});
    const apiKey = body.api_key ?? body.credentials?.api_key;
    const existing = await ctx.dbPort.get<{ id: string }>(
      "SELECT id FROM model_providers WHERE COALESCE(org_id,'') = ? AND name = ?",
      [principal.orgId, body.name],
    );
    if (existing) throw conflict("provider already exists", "ws_quota_exceeded");
    const now = Date.now();
    const id = randomId();
    const secret = secretKeyFor(ctx.env);
    const normalized = normalizeKind(body.kind, body.preset_id);
    const teamId = body.team_id ?? null;
    if (teamId) {
      const team = await findTeam(ctx, principal.orgId, teamId);
      if (!team) throw notFound("team not found");
      if (canonicalRole(principal.role) !== "org_admin" && !(await isTeamMember(ctx, principal.orgId, teamId, principal.userId))) {
        throw notFound("team not found");
      }
    }
    const visibility = body.visibility ?? (teamId ? "team" : "org");
    if (visibility === "team" && !teamId) {
      throw badRequest("team_id is required for team visibility", { visibility });
    }
    if (visibility === "platform" && canonicalRole(principal.role) !== "org_admin") {
      throw badRequest("platform providers require org_admin", { visibility });
    }
    await ctx.dbPort.run(
      `INSERT INTO model_providers (id, org_id, team_id, visibility, name, kind, base_url, region, credential_ref, enabled, health, settings,
        api_key_cipher, default_model_id, is_active, preset_id, models_synced_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'unknown', '{}', ?, NULL, 0, ?, NULL, ?, ?)`,
      [
        id,
        principal.orgId,
        teamId,
        visibility,
        body.name,
        normalized.kind,
        body.base_url,
        body.region ?? null,
        body.enabled === false ? 0 : 1,
        apiKey ? encryptSecret(secret, apiKey) : null,
        normalized.presetId,
        now,
        now,
      ],
    );
    let created = await providerRow(ctx.dbPort, id);
    if (!created) throw notFound("provider not found");
    if (body.models && body.models.length > 0) {
      await upsertProviderModels(ctx.dbPort, created, body.models, principal.orgId);
      created = (await providerRow(ctx.dbPort, id)) ?? created;
    }
    if (body.default_model) {
      await setDefaultModel(ctx.dbPort, created, body.default_model, principal.orgId);
      created = (await providerRow(ctx.dbPort, id)) ?? created;
    }
    await refreshConfig(ctx, principal.orgId);
    auditFromRequest(ctx, {
      request,
      principal,
      action: "model.provider.create",
      resourceType: "model_provider",
      resourceId: id,
      outcome: "success",
      detail: { name: body.name, kind: normalized.kind, preset_id: normalized.presetId },
    });
    return reply.code(201).send(await serializeProvider(ctx, created));
  });

  app.patch("/api/v1/model-providers/:providerId", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "model.credential.manage", {
      type: "model_provider",
      id: (request.params as { providerId?: string }).providerId ?? null,
    });
    const params = parseInput(z.object({ providerId: z.string().uuid() }), request.params, "params");
    const body = parseInput(updateProviderSchema, request.body ?? {});
    let provider = await requireAccessibleProvider(ctx, principal, params.providerId);
    const now = Date.now();
    if (body.team_id) {
      const team = await findTeam(ctx, principal.orgId, body.team_id);
      if (!team) throw notFound("team not found");
      if (canonicalRole(principal.role) !== "org_admin" && !(await isTeamMember(ctx, principal.orgId, body.team_id, principal.userId))) {
        throw notFound("team not found");
      }
    }
    const resolvedVisibility = body.visibility ?? (body.team_id === null ? "org" : undefined);
    if (resolvedVisibility === "team" && !(body.team_id ?? provider.team_id)) {
      throw badRequest("team_id is required for team visibility", { visibility: "team" });
    }
    try {
      await ctx.dbPort.run(
        `UPDATE model_providers SET
          name = COALESCE(?, name), base_url = COALESCE(?, base_url), region = COALESCE(?, region),
          enabled = COALESCE(?, enabled), preset_id = COALESCE(?, preset_id), updated_at = ?,
          team_id = CASE WHEN ? = 1 THEN ? ELSE team_id END,
          visibility = COALESCE(?, visibility)
         WHERE id = ?`,
        [
          body.name ?? null,
          body.base_url ?? null,
          body.region === undefined ? null : body.region,
          body.enabled === undefined ? null : body.enabled ? 1 : 0,
          body.preset_id === undefined ? null : body.preset_id,
          now,
          body.team_id === undefined ? 0 : 1,
          body.team_id ?? null,
          resolvedVisibility ?? null,
          provider.id,
        ],
      );
    } catch {
      throw conflict("provider name already exists", "ws_quota_exceeded");
    }
    if (body.api_key && body.api_key.length > 0) {
      await ctx.dbPort.run("UPDATE model_providers SET api_key_cipher = ?, credential_ref = NULL, updated_at = ? WHERE id = ?", [
        encryptSecret(secretKeyFor(ctx.env), body.api_key),
        now,
        provider.id,
      ]);
    }
    provider = (await providerRow(ctx.dbPort, provider.id)) ?? provider;
    if (body.models) {
      await ctx.dbPort.run("DELETE FROM models WHERE provider_id = ?", [provider.id]);
      await upsertProviderModels(ctx.dbPort, provider, body.models, principal.orgId);
      provider = (await providerRow(ctx.dbPort, provider.id)) ?? provider;
    }
    if (body.default_model !== undefined) await setDefaultModel(ctx.dbPort, provider, body.default_model, principal.orgId);
    await refreshConfig(ctx, principal.orgId);
    auditFromRequest(ctx, {
      request,
      principal,
      action: "model.provider.update",
      resourceType: "model_provider",
      resourceId: provider.id,
      outcome: "success",
      detail: { fields: Object.keys(body) },
    });
    return serializeProvider(ctx, (await providerRow(ctx.dbPort, provider.id)) ?? provider);
  });

  app.delete("/api/v1/model-providers/:providerId", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "model.credential.manage", {
      type: "model_provider",
      id: (request.params as { providerId?: string }).providerId ?? null,
    });
    const params = parseInput(z.object({ providerId: z.string().uuid() }), request.params, "params");
    const provider = await requireAccessibleProvider(ctx, principal, params.providerId);
    const models = await modelsOfProvider(ctx.dbPort, provider.id);
    const aliases = new Set(models.flatMap((model) => [model.provider_model_id, aliasFor(provider.id, model.provider_model_id)]));
    const referenced = (
      await ctx.dbPort.all<{ id: string; model_default: string | null }>(
        "SELECT id, model_default FROM workspaces WHERE org_id = ? AND deleted_at IS NULL AND model_default IS NOT NULL",
        [principal.orgId],
      )
    ).filter((row) => row.model_default !== null && aliases.has(row.model_default));
    if (referenced.length > 0) {
      throw conflict("provider is referenced by workspaces");
    }
    await ctx.dbPort.transaction(async (tx) => {
      await tx.run("DELETE FROM models WHERE provider_id = ?", [provider.id]);
      await tx.run("DELETE FROM model_providers WHERE id = ?", [provider.id]);
    });
    await refreshConfig(ctx, principal.orgId);
    auditFromRequest(ctx, {
      request,
      principal,
      action: "model.provider.delete",
      resourceType: "model_provider",
      resourceId: provider.id,
      outcome: "success",
      detail: { name: provider.name },
    });
    return reply.code(204).send();
  });

  app.post("/api/v1/model-providers/:providerId/test", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "model.credential.manage", { type: "model_provider" });
    const params = parseInput(z.object({ providerId: z.string().uuid() }), request.params, "params");
    const provider = await requireAccessibleProvider(ctx, principal, params.providerId);
    const result = await testProvider(ctx, request, provider, "test", principal.orgId);
    auditFromRequest(ctx, {
      request,
      principal,
      action: "model.provider.test",
      resourceType: "model_provider",
      resourceId: provider.id,
      outcome: result.ok ? "success" : "error",
      detail: { ok: result.ok, models: result.models.length, error_code: result.error_code },
    });
    return result;
  });

  app.post("/api/v1/model-providers/:providerId/sync", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "model.credential.manage", { type: "model_provider" });
    const params = parseInput(z.object({ providerId: z.string().uuid() }), request.params, "params");
    const provider = await requireAccessibleProvider(ctx, principal, params.providerId);
    return testProvider(ctx, request, provider, "sync", principal.orgId);
  });

  app.post("/api/v1/model-providers/:providerId/activate", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "model.credential.manage", { type: "model_provider" });
    const params = parseInput(z.object({ providerId: z.string().uuid() }), request.params, "params");
    let provider = await requireAccessibleProvider(ctx, principal, params.providerId);
    const now = Date.now();
    await ctx.dbPort.transaction(async (tx) => {
      // 不做跨租户写：org provider 只清本 org；global provider 只清 global。
      // 列表/配置按「org 优先，global 仅在 org 无 active 时视为 active」计算（见 GET /model-providers）。
      if (provider.org_id === null) {
        await tx.run("UPDATE model_providers SET is_active = 0 WHERE is_active = 1 AND org_id IS NULL");
      } else {
        await tx.run("UPDATE model_providers SET is_active = 0 WHERE is_active = 1 AND org_id = ?", [principal.orgId]);
      }
      await tx.run("UPDATE model_providers SET is_active = 1, updated_at = ? WHERE id = ?", [now, provider.id]);
    });
    provider = (await providerRow(ctx.dbPort, provider.id)) ?? provider;
    let first = (await modelsOfProvider(ctx.dbPort, provider.id))[0];
    if (!provider.default_model_id && first) {
      await setDefaultModel(ctx.dbPort, provider, first.id, principal.orgId);
      provider = (await providerRow(ctx.dbPort, provider.id)) ?? provider;
      first = (await modelsOfProvider(ctx.dbPort, provider.id))[0];
    }
    await updateDefaultPolicy(ctx.dbPort, principal, provider.default_model_id ?? first?.id ?? null);
    await refreshConfig(ctx, principal.orgId);
    auditFromRequest(ctx, {
      request,
      principal,
      action: "model.provider.activate",
      resourceType: "model_provider",
      resourceId: provider.id,
      outcome: "success",
      detail: { default_model_id: provider.default_model_id },
    });
    return serializeProvider(ctx, (await providerRow(ctx.dbPort, provider.id)) ?? provider);
  });

  // ---------------- config preview（G4 model-center）
  app.get("/api/v1/model-config/preview", async (request) => {
    const principal = await requireSession(ctx, request);
    await requirePermission(ctx, request, principal, "model.credential.manage", { type: "model_config" });
    // 与下发文件同构；apiKey 已脱敏（明文仅存在于 OPENCODE_CONFIG_OUT 写盘文件）
    return previewOpencodeConfig(ctx, principal.orgId);
  });

  // ---------------- models
  app.get("/api/v1/models", async (request) => {
    const principal = await requireSession(ctx, request);
    const resolved = await resolvePolicy(ctx.dbPort, principal);
    const isAdmin = await hasPermission(ctx, principal, "model.catalog.read.all");
    const query = parseInput(
      z.object({ capability: z.string().optional(), enabled: z.enum(["true", "false"]).optional() }),
      request.query ?? {},
      "query",
    );
    let models = await listEnabledModels(ctx.dbPort, principal.orgId);
    if (query.capability) {
      models = models.filter((model) => jsonArray(model.capabilities).includes(query.capability!));
    }
    const items = models
      .filter((model) => isAdmin || resolved.allowedModelIds.has(model.id))
      .map((model) => serializeModel(model, isAdmin || resolved.allowedModelIds.has(model.id)));
    return { items, next_cursor: null, request_id: currentRequestId(request) };
  });

  app.get("/api/v1/models/:modelId", async (request) => {
    const principal = await requireSession(ctx, request);
    const params = parseInput(z.object({ modelId: z.string().uuid() }), request.params, "params");
    const model = (await listEnabledModels(ctx.dbPort, principal.orgId)).find((item) => item.id === params.modelId);
    if (!model) throw notFound("Model not found");
    const resolved = await resolvePolicy(ctx.dbPort, principal);
    const isAdmin = await hasPermission(ctx, principal, "model.catalog.read.all");
    if (!isAdmin && !resolved.allowedModelIds.has(model.id)) throw notFound("Model not found");
    return serializeModel(model, true);
  });

  // ---------------- policies
  app.get("/api/v1/model-policies", async (request) => {
    const principal = await requireSession(ctx, request);
    const rows = await ctx.dbPort.all<PolicyRow>(
      "SELECT * FROM model_policies WHERE org_id = ? ORDER BY is_default DESC, created_at",
      [principal.orgId],
    );
    const items = await Promise.all(rows.map((row) => serializePolicy(ctx.dbPort, row)));
    return { items, next_cursor: null, request_id: currentRequestId(request) };
  });

  app.post("/api/v1/model-policies", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "model.policy.manage", { type: "model_policy" });
    const body = parseInput(createPolicySchema, request.body ?? {});
    const now = Date.now();
    const id = randomId();
    const teamId = body.team_id ?? null;
    if (teamId) {
      const team = await findTeam(ctx, principal.orgId, teamId);
      if (!team) throw notFound("team not found");
    }
    const isDefault = teamId ? false : body.is_default !== false;
    await ctx.dbPort.transaction(async (tx) => {
      if (isDefault) {
        await tx.run("UPDATE model_policies SET is_default = 0 WHERE org_id = ?", [principal.orgId]);
      }
      await tx.run(
        `INSERT INTO model_policies (id, org_id, team_id, name, description, default_model_id, is_default, enforcement,
          cost_budget_usd, version, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        [
          id,
          principal.orgId,
          teamId,
          body.name,
          body.description ?? null,
          body.default_model_id ?? null,
          isDefault ? 1 : 0,
          body.enforcement ?? "enforce",
          body.cost_budget_usd ?? null,
          principal.userId,
          now,
          now,
        ],
      );
      await replacePolicyRules(tx, id, principal.orgId, body.rules as PolicyRuleInput[]);
    });
    auditFromRequest(ctx, {
      request,
      principal,
      action: "model.policy.create",
      resourceType: "model_policy",
      resourceId: id,
      outcome: "success",
      detail: { name: body.name, rules: body.rules.length, team_id: teamId },
    });
    return reply.code(201).send(await serializePolicy(ctx.dbPort, await policyRow(ctx.dbPort, principal.orgId, id)));
  });

  app.get("/api/v1/model-policies/:policyId", async (request) => {
    const principal = await requireSession(ctx, request);
    const params = parseInput(z.object({ policyId: z.string().uuid() }), request.params, "params");
    return serializePolicy(ctx.dbPort, await policyRow(ctx.dbPort, principal.orgId, params.policyId));
  });

  app.put("/api/v1/model-policies/:policyId", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "model.policy.manage", {
      type: "model_policy",
      id: (request.params as { policyId?: string }).policyId ?? null,
    });
    const params = parseInput(z.object({ policyId: z.string().uuid() }), request.params, "params");
    const body = parseInput(replacePolicySchema, request.body ?? {});
    const row = await policyRow(ctx.dbPort, principal.orgId, params.policyId);
    const now = Date.now();
    if (body.team_id) {
      const team = await findTeam(ctx, principal.orgId, body.team_id);
      if (!team) throw notFound("team not found");
    }
    const nextTeamId = body.team_id === undefined ? row.team_id : body.team_id;
    const nextIsDefault = nextTeamId ? false : body.is_default === undefined ? row.is_default : body.is_default;
    await ctx.dbPort.transaction(async (tx) => {
      if (nextIsDefault && !row.is_default) {
        await tx.run("UPDATE model_policies SET is_default = 0 WHERE org_id = ?", [principal.orgId]);
      }
      await tx.run(
        `UPDATE model_policies SET name = ?, description = ?, default_model_id = ?, is_default = ?, enforcement = ?,
          cost_budget_usd = ?, version = version + 1, updated_at = ?,
          team_id = CASE WHEN ? = 1 THEN ? ELSE team_id END WHERE id = ?`,
        [
          body.name ?? row.name,
          body.description ?? row.description,
          body.default_model_id ?? row.default_model_id,
          nextIsDefault ? 1 : 0,
          body.enforcement ?? row.enforcement,
          body.cost_budget_usd ?? row.cost_budget_usd,
          now,
          body.team_id === undefined ? 0 : 1,
          body.team_id ?? null,
          row.id,
        ],
      );
      if (body.rules) await replacePolicyRules(tx, row.id, principal.orgId, body.rules as PolicyRuleInput[]);
    });
    auditFromRequest(ctx, {
      request,
      principal,
      action: "model.policy.update",
      resourceType: "model_policy",
      resourceId: row.id,
      outcome: "success",
      detail: { rules: body.rules?.length ?? null, team_id: nextTeamId },
    });
    return serializePolicy(ctx.dbPort, await policyRow(ctx.dbPort, principal.orgId, row.id));
  });

  app.post("/api/v1/model-policies/:policyId/preview", async (request) => {
    const principal = await requireSession(ctx, request);
    await requirePermission(ctx, request, principal, "model.policy.manage", { type: "model_policy" });
    const params = parseInput(z.object({ policyId: z.string().uuid() }), request.params, "params");
    const policy = await policyRow(ctx.dbPort, principal.orgId, params.policyId);
    const body = parseInput(
      z.object({ user_id: z.string().uuid().optional(), team_id: z.string().uuid().nullish() }),
      request.body ?? {},
    );
    let targetUserId = principal.userId;
    let targetRole: string = principal.role;
    if (body.user_id) {
      const membership = await findActiveOrgMembership(ctx, principal.orgId, body.user_id);
      if (!membership) throw notFound("user not found");
      targetUserId = body.user_id;
      targetRole = membership.role;
    }
    if (body.team_id) {
      const team = await findTeam(ctx, principal.orgId, body.team_id);
      if (!team) throw notFound("team not found");
    }
    const subject = await loadPolicySubject(ctx.dbPort, principal.orgId, targetUserId, targetRole, body.team_id ?? null);
    const resolved = await resolvePolicyForSubject(ctx.dbPort, subject);
    const baseline = await resolvePolicy(ctx.dbPort, principal);
    const users = await countActiveOrgMembers(ctx, principal.orgId);
    const workspaces = await countActiveWorkspaces(ctx, principal.orgId);
    return {
      policy_id: policy.id,
      target: { user_id: targetUserId, team_id: body.team_id ?? null, role: targetRole },
      affected_users: users,
      affected_workspaces: workspaces,
      newly_allowed: [...resolved.allowedModelIds].filter((id) => !baseline.allowedModelIds.has(id)),
      newly_denied: [...resolved.deniedModelIds].filter((id) => !baseline.deniedModelIds.has(id)),
      default_model_changed: resolved.defaultModelId !== baseline.defaultModelId,
      warnings: [],
      ...serializePreview(resolved),
      request_id: currentRequestId(request),
    };
  });
}
