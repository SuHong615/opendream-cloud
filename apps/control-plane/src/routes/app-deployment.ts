// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import type { Principal } from "../types";
import { ApiError, conflict, forbidden, notFound } from "../lib/errors";
import { canonicalRole } from "../lib/permissions";
import { randomId, sha256Hex } from "../lib/crypto";
import {
  applicationNextStatus,
  applicationQuota,
  findApplication,
  findApplicationBySlug,
  hasPublishedApplicationRelease,
  insertApplication,
  listApplications,
  updateApplication,
  type ApplicationRow,
  type ApplicationStatus,
  type ApplicationVisibility,
} from "../repositories/applications";
import {
  findRelease,
  insertReleaseDraft,
  listReleases,
  markReleaseDeprecated,
  markReleasePublished,
  ReleaseContentConflictError,
  ReleaseIdempotencyConflictError,
  type ReleaseRow,
} from "../repositories/releases";
import {
  findRuntimeProfile,
  insertRuntimeProfile,
  jsonValue,
  listRuntimeProfiles,
  redactRuntimeProfileSecrets,
  RuntimeProfileSecretError,
  updateRuntimeProfile,
  type RuntimeProfileRow,
} from "../repositories/runtime-profiles";
import {
  deploymentQuota,
  findDeployment,
  findDeploymentByIdempotency,
  insertDeployment,
  listDeploymentEvents,
  listDeployments,
  transitionDeployment,
  updateDeploymentURL,
  DeploymentIdempotencyConflictError,
  type DeploymentStatus,
  type DeploymentWithNames,
} from "../repositories/deployments";
import {
  decideAppEntitlement,
  expireAppEntitlements,
  findAppEntitlement,
  findCurrentAppEntitlement,
  hasActiveAppEntitlement,
  insertAppEntitlement,
  listAppEntitlements,
  revokeAppEntitlement,
  type AppEntitlementWithNames,
} from "../repositories/app-entitlements";
import {
  findTeam,
  isTeamAdmin,
  isTeamMember,
  listAdminTeamIds,
  listTeamsForUser,
} from "../repositories/teams";
import { auditFromRequest, requestIdFor } from "../services/audit";
import { requirePermission } from "../services/authz";
import { issueDeploymentTicket } from "../services/tickets";
import type { DeploymentRunnerRequest } from "../deployment/runner";
import { parseInput, requireCsrf, requireSession } from "./shared";

const uuid = z.string().uuid();
const idParams = z.object({ id: uuid });
const appIdParams = z.object({ id: uuid });
const releaseParams = z.object({ id: uuid, releaseId: uuid });
const deploymentParams = z.object({ id: uuid });

function toIso(value: number | null | undefined): string | null {
  return value === null || value === undefined ? null : new Date(value).toISOString();
}

function serializeApplication(row: ApplicationRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    team_id: row.team_id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    status: row.status,
    visibility: row.visibility,
    owner_user_id: row.owner_user_id,
    created_by: row.created_by,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    allowed_next_status: applicationNextStatus(row.status),
  };
}

function serializeRelease(row: ReleaseRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    team_id: row.team_id,
    kind: row.kind,
    resource_id: row.resource_id,
    version: Number(row.version),
    content_hash: row.content_hash,
    manifest: jsonValue(row.manifest),
    status: row.status,
    created_by: row.created_by,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    deprecated_at: toIso(row.deprecated_at),
    immutable: row.status === "published" || row.status === "deprecated",
  };
}

function serializeRuntimeProfile(row: RuntimeProfileRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    name: row.name,
    mode: row.mode,
    status: row.status,
    resource_spec: redactRuntimeProfileSecrets(jsonValue(row.resource_spec)),
    image: row.image,
    network_policy_template_ref: row.network_policy_template_ref,
    storage_spec: redactRuntimeProfileSecrets(jsonValue(row.storage_spec)),
    quota: redactRuntimeProfileSecrets(jsonValue(row.quota)),
    security_context: redactRuntimeProfileSecrets(jsonValue(row.security_context)),
    platform_managed: row.org_id === null,
    created_by: row.created_by,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

function serializeDeployment(row: DeploymentWithNames) {
  return {
    id: row.id,
    org_id: row.org_id,
    team_id: row.team_id,
    app_id: row.app_id,
    app_name: row.app_name,
    release_id: row.release_id,
    release_version: Number(row.release_version),
    runtime_profile_id: row.runtime_profile_id,
    runtime_profile_name: row.runtime_profile_name,
    mode: row.mode,
    status: row.status,
    url: row.url,
    quota: jsonValue(row.quota),
    retention_policy: jsonValue(row.retention_policy),
    failure_reason: row.failure_reason,
    created_by: row.created_by,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    deleted_at: toIso(row.deleted_at),
  };
}

function serializeEntitlement(row: AppEntitlementWithNames) {
  return {
    id: row.id,
    org_id: row.org_id,
    user_id: row.user_id,
    team_id: row.team_id,
    team_name: row.team_name,
    app_id: row.app_id,
    app_name: row.app_name,
    state: row.state,
    support_reason: row.support_reason,
    requested_at: toIso(row.requested_at),
    decided_at: toIso(row.decided_at),
    decided_by: row.decided_by,
    revoked_at: toIso(row.revoked_at),
    revoke_reason: row.revoke_reason,
    expires_at: toIso(row.expires_at),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

function idempotencyKey(request: FastifyRequest): string {
  const raw = request.headers["idempotency-key"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || value.trim().length < 8 || value.length > 200) {
    throw new ApiError({
      code: "validation_failed",
      message: "a stable Idempotency-Key header of 8-200 characters is required",
      reason: "idempotency_key_required",
    });
  }
  return value.trim();
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, stableValue(child)]),
  );
}

function payloadHash(value: unknown): string {
  return sha256Hex(JSON.stringify(stableValue(value)));
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  return slug || "app-" + crypto.randomUUID().slice(0, 8);
}

function denyTeamScope(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  resourceType: string,
  resourceId: string,
  teamId: string,
  reason = "team_scope",
): never {
  auditFromRequest(ctx, {
    request,
    principal,
    action: "authz.denied",
    resourceType,
    resourceId,
    outcome: "denied",
    detail: { role: principal.role, reason, team_id: teamId },
  });
  throw forbidden("team scope required", { reason });
}

async function requireTeamMembership(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  teamId: string,
  resourceType: string,
  resourceId: string,
): Promise<void> {
  if (canonicalRole(principal.role) === "org_admin") return;
  if (!(await findTeam(ctx, principal.orgId, teamId))) throw notFound("team not found");
  if (!(await isTeamMember(ctx, principal.orgId, teamId, principal.userId))) {
    denyTeamScope(ctx, request, principal, resourceType, resourceId, teamId, "team_membership_required");
  }
}

async function applicationReadable(
  ctx: AppContext,
  principal: Principal,
  row: ApplicationRow,
): Promise<boolean> {
  const role = canonicalRole(principal.role);
  if (role === "org_admin" || role === "auditor") return true;
  const member = await isTeamMember(ctx, principal.orgId, row.team_id, principal.userId);
  if (role === "viewer") {
    if (!member || !["released", "live"].includes(row.status)) return false;
    const entitlement = await findCurrentAppEntitlement(
      ctx,
      principal.orgId,
      principal.userId,
      row.id,
      row.team_id,
    );
    if (entitlement?.state !== "approved" || (entitlement.expires_at !== null && entitlement.expires_at <= Date.now())) return false;
    return hasPublishedApplicationRelease(ctx, principal.orgId, row.id);
  }
  if (row.visibility === "private") return row.owner_user_id === principal.userId;
  if (row.visibility === "org") return true;
  return member;
}

async function requireApplicationRead(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  id: string,
): Promise<ApplicationRow> {
  const row = await findApplication(ctx, principal.orgId, id);
  if (!row) throw notFound("application not found");
  if (!(await applicationReadable(ctx, principal, row))) {
    denyTeamScope(ctx, request, principal, "application", row.id, row.team_id, "application_visibility");
  }
  return row;
}

async function requireApplicationWrite(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  id: string,
): Promise<ApplicationRow> {
  const row = await findApplication(ctx, principal.orgId, id);
  if (!row) throw notFound("application not found");
  await requireTeamMembership(ctx, request, principal, row.team_id, "application", row.id);
  return row;
}

function mapRepositoryError(error: unknown): never {
  if (error instanceof ReleaseContentConflictError) {
    throw conflict(error.message, "duplicate_release_content");
  }
  if (error instanceof ReleaseIdempotencyConflictError || error instanceof DeploymentIdempotencyConflictError) {
    throw new ApiError({ code: "idempotency_conflict", message: error.message });
  }
  if (error instanceof RuntimeProfileSecretError) {
    throw new ApiError({ code: "validation_failed", message: error.message });
  }
  throw error;
}

function auditSuccess(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  action: string,
  resourceType: string,
  resourceId: string,
  detail: Record<string, unknown> = {},
  auditId?: string,
): string {
  return auditFromRequest(ctx, {
    id: auditId,
    request,
    principal,
    action,
    resourceType,
    resourceId,
    outcome: "success",
    detail,
  });
}

function requireDeploymentConfirmation(
  request: FastifyRequest,
  deploymentId: string,
  body: unknown,
): void {
  const confirmation = parseInput(
    z.object({
      confirm: z.literal(true),
      confirm_deployment_id: uuid,
    }),
    body ?? {},
  );
  if (confirmation.confirm_deployment_id !== deploymentId) {
    throw new ApiError({
      code: "validation_failed",
      message: "confirm_deployment_id must match the deployment id",
    });
  }
}

function assertApplicationDeployable(application: ApplicationRow): void {
  if (application.status === "suspended" || application.status === "retired") {
    throw new ApiError({
      code: "precondition_failed",
      message: "suspended or retired applications cannot create deployments",
      reason: "application_not_deployable",
      details: { app_id: application.id, status: application.status, team_id: application.team_id },
    });
  }
}

function deploymentQuotaDetails(
  quota: { teamUsed: number; orgUsed: number; teamLimit: number; orgLimit: number } | null,
  orgId: string,
  teamId: string,
): Record<string, unknown> {
  if (!quota) {
    return {
      resource: "deployment",
      current: 0,
      used: 0,
      limit: 0,
      scope: "quota_not_configured",
      team_id: teamId,
      org_id: orgId,
      release_method: "request a deployment quota allocation from the organization administrator",
    };
  }
  const teamExhausted = quota.teamUsed >= quota.teamLimit;
  const orgExhausted = quota.orgUsed >= quota.orgLimit;
  const scope = teamExhausted && orgExhausted ? "team_and_org" : teamExhausted ? "team" : "org";
  const used = scope === "org" ? quota.orgUsed : quota.teamUsed;
  const limit = scope === "org" ? quota.orgLimit : teamExhausted && !orgExhausted ? quota.teamLimit : Math.min(quota.teamLimit, quota.orgLimit);
  return {
    resource: "deployment",
    current: used,
    used,
    limit,
    scope,
    team_id: teamId,
    org_id: orgId,
    team_used: quota.teamUsed,
    team_limit: quota.teamLimit,
    org_used: quota.orgUsed,
    org_limit: quota.orgLimit,
    release_method: "stop or delete an active deployment, or request a quota increase",
  };
}

function retentionInstant(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || value.trim() === "") return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function assertRetentionAllowsDelete(deployment: DeploymentWithNames, now = Date.now()): void {
  const policy = jsonValue(deployment.retention_policy);
  const record = policy && typeof policy === "object" && !Array.isArray(policy)
    ? policy as Record<string, unknown>
    : {};
  const legalHoldValue = record.legal_hold ?? record.legal_hold_active ?? record.legalHold;
  const legalHold = legalHoldValue === true || legalHoldValue === "active" ||
    (!!legalHoldValue && typeof legalHoldValue === "object" && (legalHoldValue as Record<string, unknown>).active === true);
  const futureField = ["delete_after", "retain_until", "retention_until"].find((field) => {
    const instant = retentionInstant(record[field]);
    return instant !== null && instant > now;
  });
  if (legalHold || futureField) {
    throw new ApiError({
      code: "precondition_failed",
      message: "deployment retention policy still prevents deletion",
      reason: "retention_active",
      details: {
        deployment_id: deployment.id,
        retention_policy: record,
        block: legalHold ? "legal_hold" : futureField,
        until: futureField ? record[futureField] : null,
      },
    });
  }
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function nonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

function retentionDays(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
}

/**
 * Translate the control-plane runtime profile into the operator CRD contract.
 * This is deliberately fail closed: a missing/incompatible profile is reported
 * to the caller rather than silently selecting a weaker runtime.
 */
async function deploymentRunnerRequest(
  ctx: AppContext,
  deployment: DeploymentWithNames,
): Promise<DeploymentRunnerRequest> {
  const profile = await findRuntimeProfile(ctx, deployment.org_id, deployment.runtime_profile_id);
  if (!profile) throw new Error("runtime_profile_not_found");
  if (profile.mode !== deployment.mode) throw new Error("runtime_profile_mode_mismatch");

  const resources = recordOf(jsonValue(profile.resource_spec));
  const requests = recordOf(resources.requests);
  const limits = recordOf(resources.limits);
  const storage = recordOf(jsonValue(profile.storage_spec));
  const retention = recordOf(jsonValue(deployment.retention_policy));
  const envFrom = recordOf(resources.envFrom ?? resources.env_from);
  const portValue = resources.port ?? resources.containerPort;
  const parsedPort = typeof portValue === "number" ? portValue : Number(portValue ?? 3000);
  const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 3000;
  const storageSize = nonEmptyString(storage.size, storage.storageSize, storage.storage_size) ?? "10Gi";
  const secret = nonEmptyString(
    resources.envFromSecret,
    resources.env_from_secret,
    resources.envSecretName,
    envFrom.secretName,
    envFrom.secret,
  );
  const days = retentionDays(
    retention.pvcRetainDays
      ?? retention.pvc_retain_days
      ?? retention.pvcRetentionDays
      ?? retention.pvc_retention_days,
  );

  return {
    deploymentId: deployment.id,
    orgId: deployment.org_id,
    teamId: deployment.team_id,
    appId: deployment.app_id,
    releaseId: deployment.release_id,
    runtimeProfileId: deployment.runtime_profile_id,
    mode: deployment.mode,
    runtime: {
      image: profile.image,
      cpu: nonEmptyString(resources.cpu, requests.cpu, limits.cpu) ?? "500m",
      memory: nonEmptyString(resources.memory, requests.memory, limits.memory) ?? "512Mi",
      ...(secret ? { envFromSecret: secret } : {}),
      port,
      ...(deployment.mode === "dedicated" ? { storageSize } : {}),
    },
    netpolProfile: deployment.mode === "dedicated" ? "dedicated-default" : "shared-default",
    pvcRetainDays: deployment.mode === "dedicated" ? days : 0,
    url: deployment.url,
  };
}

async function applyRunnerStatus(
  ctx: AppContext,
  deployment: DeploymentWithNames,
  status: DeploymentStatus,
  actorId: string,
  reason: string | null,
  metadata: Record<string, unknown> = {},
  requestId: string,
  auditId?: string,
): Promise<DeploymentWithNames> {
  let current = deployment;
  const pathFor = (from: DeploymentStatus, to: DeploymentStatus): DeploymentStatus[] => {
    if (from === to) return [];
    if (to === "failed" || to === "stopped") return [to];
    if (to === "deleted") return [to];
    if (to === "provisioning") return ["provisioning"];
    if (to === "deploying") return ["provisioning", "deploying"];
    if (to === "running") return ["provisioning", "deploying", "running"];
    if (to === "degraded") return ["provisioning", "deploying", "running", "degraded"];
    return [];
  };
  for (const next of pathFor(current.status, status)) {
    const changed = await transitionDeployment(ctx, {
      orgId: current.org_id,
      deploymentId: current.id,
      to: next,
      actorId,
      reason,
      metadata: {
        ...(next === status ? metadata : {}),
        ...(auditId ? { audit_id: auditId } : {}),
        ...(next === status && metadata.url !== undefined ? { url: metadata.url } : {}),
      },
      allowIdempotent: true,
      requestId,
      now: Date.now(),
    });
    if (!changed) {
      throw conflict("deployment runner reported an invalid control-plane transition", "deployment_state_conflict");
    }
    current = changed.row;
  }
  return current;
}

async function runProvision(
  ctx: AppContext,
  deployment: DeploymentWithNames,
  actorId: string,
  requestId: string,
  auditId?: string,
): Promise<DeploymentWithNames> {
  let result;
  try {
    result = await ctx.deploymentRunner.provision(await deploymentRunnerRequest(ctx, deployment));
  } catch (error) {
    result = {
      status: "failed" as const,
      reason: error instanceof Error ? error.message : "deployment_runner_failed",
      metadata: { runner_error: true },
    };
  }
  return applyRunnerStatus(
    ctx,
    deployment,
    result.status,
    actorId,
    result.reason ?? (result.status === "failed" ? "deployment_runner_failed" : "runner_reported"),
    { ...(result.metadata ?? {}), ...(result.url === undefined ? {} : { url: result.url }) },
    requestId,
    auditId,
  );
}

async function runStop(
  ctx: AppContext,
  deployment: DeploymentWithNames,
  actorId: string,
  requestId: string,
  auditId?: string,
): Promise<DeploymentWithNames> {
  let result;
  try {
    result = await ctx.deploymentRunner.stop(await deploymentRunnerRequest(ctx, deployment));
  } catch (error) {
    result = {
      status: "failed" as const,
      reason: error instanceof Error ? error.message : "deployment_runner_failed",
      metadata: { runner_error: true },
    };
  }
  return applyRunnerStatus(
    ctx,
    deployment,
    result.status,
    actorId,
    result.reason ?? (result.status === "failed" ? "deployment_runner_failed" : "runner_reported"),
    { ...(result.metadata ?? {}), ...(result.url === undefined ? {} : { url: result.url }) },
    requestId,
    auditId,
  );
}

async function runDelete(
  ctx: AppContext,
  deployment: DeploymentWithNames,
  actorId: string,
  requestId: string,
  auditId?: string,
): Promise<DeploymentWithNames> {
  assertRetentionAllowsDelete(deployment);
  let result;
  try {
    result = await ctx.deploymentRunner.delete(await deploymentRunnerRequest(ctx, deployment));
  } catch (error) {
    result = {
      status: "failed" as const,
      reason: error instanceof Error ? error.message : "deployment_runner_failed",
      metadata: { runner_error: true },
    };
  }
  return applyRunnerStatus(
    ctx,
    deployment,
    result.status,
    actorId,
    result.reason ?? (result.status === "failed" ? "deployment_runner_failed" : "runner_reported"),
    { ...(result.metadata ?? {}), ...(result.url === undefined ? {} : { url: result.url }) },
    requestId,
    auditId,
  );
}

async function requireDeploymentRead(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  id: string,
): Promise<DeploymentWithNames> {
  const deployment = await findDeployment(ctx, principal.orgId, id);
  if (!deployment) throw notFound("deployment not found", "deployment_not_found");
  const role = canonicalRole(principal.role);
  if (role !== "org_admin" && role !== "auditor") {
    if (!(await isTeamMember(ctx, principal.orgId, deployment.team_id, principal.userId))) {
      denyTeamScope(ctx, request, principal, "deployment", deployment.id, deployment.team_id, "team_scope");
    }
  }
  return deployment;
}

async function requireDeploymentWrite(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  id: string,
): Promise<DeploymentWithNames> {
  const deployment = await requireDeploymentRead(ctx, request, principal, id);
  await requireTeamMembership(ctx, request, principal, deployment.team_id, "deployment", deployment.id);
  return deployment;
}

export function registerApplicationDeploymentRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get("/api/v1/apps", async (request) => {
    const principal = await requireSession(ctx, request);
    const query = parseInput(
      z.object({
        scope: z.enum(["work", "studio"]).default("studio"),
        q: z.string().trim().max(120).optional(),
        status: z
          .enum(["draft", "building", "testing", "released", "live", "suspended", "retired"])
          .optional(),
      }),
      request.query ?? {},
      "query",
    );
    await requirePermission(ctx, request, principal, "app.read", { type: "application" });
    const role = canonicalRole(principal.role);
    await expireAppEntitlements(ctx, principal.orgId, Date.now(), {
      requestId: requestIdFor(request),
    });
    let statuses: ApplicationStatus[] | undefined = query.status ? [query.status] : undefined;
    if (query.scope === "work" || role === "viewer") {
      const workStatuses: ApplicationStatus[] = ["released", "live"];
      statuses = statuses
        ? statuses.filter((status) => workStatuses.includes(status))
        : workStatuses;
      if (statuses.length === 0) return { items: [], next_cursor: null };
    }
    const includeAllTeams = role === "org_admin" || role === "auditor";
    const teams = includeAllTeams ? [] : await listTeamsForUser(ctx, principal.orgId, principal.userId);
    const result = await listApplications(ctx, principal.orgId, {
      q: query.q,
      statuses,
      teamIds: teams.map((team) => team.id),
      userId: principal.userId,
      grantedToUserId: role === "viewer" ? principal.userId : undefined,
      includeAllTeams,
      includeOrgVisibility: !includeAllTeams,
      requirePublishedApplicationRelease: query.scope === "work" || role === "viewer",
    });
    return {
      items: result.rows.map(serializeApplication),
      next_cursor: result.nextOffset === null ? null : String(result.nextOffset),
    };
  });

  app.post("/api/v1/apps", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "app.create", { type: "application" });
    const body = parseInput(
      z.object({
        team_id: uuid,
        name: z.string().trim().min(1).max(120),
        slug: z.string().trim().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u).optional(),
        description: z.string().max(2000).nullish(),
        visibility: z.enum(["private", "team", "org"]).default("team"),
      }),
      request.body ?? {},
    );
    const team = await findTeam(ctx, principal.orgId, body.team_id);
    if (!team) throw notFound("team not found");
    await requireTeamMembership(ctx, request, principal, team.id, "team", team.id);
    const quota = await applicationQuota(ctx, principal.orgId, team.id);
    if (!quota || quota.teamUsed >= quota.teamLimit || quota.orgUsed >= quota.orgLimit) {
      throw new ApiError({
        code: "conflict",
        message: "application quota has no headroom",
        reason: "app_quota_exceeded",
        details: quota ?? { team_id: team.id },
      });
    }
    const slug = body.slug ?? slugify(body.name);
    if (await findApplicationBySlug(ctx, principal.orgId, slug)) {
      throw conflict("application slug already exists", "invalid_state_transition");
    }
    let row: ApplicationRow;
    try {
      row = await insertApplication(ctx, {
        orgId: principal.orgId,
        teamId: team.id,
        name: body.name,
        slug,
        description: body.description ?? null,
        visibility: body.visibility ?? "team",
        ownerUserId: principal.userId,
        now: Date.now(),
      });
    } catch (error) {
      if (await findApplicationBySlug(ctx, principal.orgId, slug)) {
        throw conflict("application slug already exists", "invalid_state_transition");
      }
      throw error;
    }
    auditSuccess(ctx, request, principal, "application.created", "application", row.id, {
      team_id: row.team_id,
      slug: row.slug,
    });
    return reply.code(201).send(serializeApplication(row));
  });

  app.get("/api/v1/apps/:id", async (request) => {
    const principal = await requireSession(ctx, request);
    const { id } = parseInput(appIdParams, request.params, "params");
    const row = await findApplication(ctx, principal.orgId, id);
    if (!row) throw notFound("application not found");
    await requirePermission(ctx, request, principal, "app.read", { type: "application", id });
    const readable = await applicationReadable(ctx, principal, row);
    if (!readable) {
      denyTeamScope(ctx, request, principal, "application", row.id, row.team_id, "application_visibility");
    }
    return serializeApplication(row);
  });

  app.patch("/api/v1/apps/:id", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(appIdParams, request.params, "params");
    const current = await requireApplicationWrite(ctx, request, principal, id);
    await requirePermission(ctx, request, principal, "app.manage", { type: "application", id });
    const body = parseInput(
      z
        .object({
          team_id: uuid.optional(),
          name: z.string().trim().min(1).max(120).optional(),
          description: z.string().max(2000).nullish(),
          visibility: z.enum(["private", "team", "org"]).optional(),
          status: z
            .enum(["draft", "building", "testing", "released", "live", "suspended", "retired"])
            .optional(),
        })
        .refine((value) => Object.keys(value).length > 0, { message: "at least one field is required" }),
      request.body ?? {},
    );
    if (body.team_id && body.team_id !== current.team_id) {
      const team = await findTeam(ctx, principal.orgId, body.team_id);
      if (!team) throw notFound("team not found");
      await requireTeamMembership(ctx, request, principal, team.id, "team", team.id);
    }
    const updated = await updateApplication(ctx, {
      orgId: principal.orgId,
      id,
      teamId: body.team_id,
      name: body.name,
      description: body.description,
      visibility: body.visibility as ApplicationVisibility | undefined,
      status: body.status as ApplicationStatus | undefined,
      actorId: principal.userId,
      now: Date.now(),
    });
    if (!updated) {
      throw conflict("application state transition is not allowed", "invalid_state_transition");
    }
    auditSuccess(ctx, request, principal, "application.updated", "application", id, {
      status: updated.status,
      team_id: updated.team_id,
    });
    return serializeApplication(updated);
  });

  app.get("/api/v1/apps/:id/releases", async (request) => {
    const principal = await requireSession(ctx, request);
    const { id } = parseInput(appIdParams, request.params, "params");
    const application = await findApplication(ctx, principal.orgId, id);
    if (!application) throw notFound("application not found");
    await requirePermission(ctx, request, principal, "app.read", { type: "application", id });
    if (!(await applicationReadable(ctx, principal, application))) {
      denyTeamScope(ctx, request, principal, "application", id, application.team_id, "application_visibility");
    }
    const rows = await listReleases(ctx, principal.orgId, id, "application");
    return { items: rows.map(serializeRelease), next_cursor: null };
  });

  app.post("/api/v1/apps/:id/releases", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(appIdParams, request.params, "params");
    const application = await requireApplicationWrite(ctx, request, principal, id);
    await requirePermission(ctx, request, principal, "app.publish", { type: "application", id });
    const key = idempotencyKey(request);
    const body = parseInput(
      z.object({
        manifest: z.record(z.string(), z.unknown()),
        content_hash: z.string().trim().min(16).max(128).optional(),
      }),
      request.body ?? {},
    );
    const contentHash = body.content_hash ?? sha256Hex(JSON.stringify(stableValue(body.manifest)));
    const hash = payloadHash({ kind: "application", manifest: body.manifest, content_hash: contentHash });
    let created;
    try {
      created = await insertReleaseDraft(ctx, {
        orgId: principal.orgId,
        teamId: application.team_id,
        kind: "application",
        resourceId: id,
        contentHash,
        manifest: body.manifest,
        idempotencyKey: key,
        idempotencyHash: hash,
        actorId: principal.userId,
        now: Date.now(),
      });
    } catch (error) {
      mapRepositoryError(error);
    }
    if (created.replayed) reply.header("Idempotency-Replayed", "true");
    auditSuccess(ctx, request, principal, created.replayed ? "app.release.replayed" : "app.release.created", "release", created.row.id, {
      application_id: id,
      version: created.row.version,
      idempotency_key: key,
    });
    return reply.code(created.replayed ? 200 : 201).send(serializeRelease(created.row));
  });

  app.post("/api/v1/apps/:id/releases/:releaseId/publish", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id, releaseId } = parseInput(releaseParams, request.params, "params");
    await requireApplicationWrite(ctx, request, principal, id);
    await requirePermission(ctx, request, principal, "app.publish", { type: "release", id: releaseId });
    const release = await findRelease(ctx, principal.orgId, releaseId);
    if (!release || release.kind !== "application" || release.resource_id !== id) {
      throw notFound("release not found");
    }
    const requestId = requestIdFor(request);
    const published = await markReleasePublished(ctx, {
      orgId: principal.orgId,
      id: releaseId,
      actorId: principal.userId,
      requestId,
      now: Date.now(),
    });
    if (!published) throw conflict("release cannot be published from its current state", "invalid_state_transition");
    const auditId = auditSuccess(ctx, request, principal, "app.release.published", "release", releaseId, {
      application_id: id,
      version: published.row.version,
      changed: published.changed,
    });
    return {
      ...serializeRelease(published.row),
      request_id: requestId,
      audit_id: auditId,
    };
  });

  app.post("/api/v1/apps/:id/releases/:releaseId/deprecate", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id, releaseId } = parseInput(releaseParams, request.params, "params");
    await requireApplicationWrite(ctx, request, principal, id);
    await requirePermission(ctx, request, principal, "app.publish", { type: "release", id: releaseId });
    const release = await findRelease(ctx, principal.orgId, releaseId);
    if (!release || release.kind !== "application" || release.resource_id !== id) {
      throw notFound("release not found");
    }
    const deprecated = await markReleaseDeprecated(ctx, {
      orgId: principal.orgId,
      id: releaseId,
      actorId: principal.userId,
      now: Date.now(),
    });
    if (!deprecated) throw conflict("only a published release can be deprecated", "invalid_state_transition");
    auditSuccess(ctx, request, principal, "app.release.deprecated", "release", releaseId, {
      application_id: id,
      version: deprecated.row.version,
      changed: deprecated.changed,
    });
    return serializeRelease(deprecated.row);
  });


  app.get("/api/v1/runtime-profiles", async (request) => {
    const principal = await requireSession(ctx, request);
    await requirePermission(ctx, request, principal, "app.deployment.read", { type: "runtime_profile" });
    const query = parseInput(
      z.object({
        mode: z.enum(["shared", "dedicated"]).optional(),
        status: z.enum(["active", "inactive"]).optional(),
        q: z.string().trim().max(120).optional(),
      }),
      request.query ?? {},
      "query",
    );
    const rows = await listRuntimeProfiles(ctx, principal.orgId, query);
    return { items: rows.map(serializeRuntimeProfile), next_cursor: null };
  });

  app.post("/api/v1/runtime-profiles", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "app.deployment.manage", { type: "runtime_profile" });
    const body = parseInput(
      z.object({
        name: z.string().trim().min(1).max(120),
        mode: z.enum(["shared", "dedicated"]),
        status: z.enum(["active", "inactive"]).default("active"),
        resource_spec: z.record(z.string(), z.unknown()),
        image: z.string().trim().min(1).max(500),
        network_policy_template_ref: z.string().trim().min(1).max(200),
        storage_spec: z.record(z.string(), z.unknown()).default({}),
        quota: z.record(z.string(), z.unknown()).default({}),
        security_context: z.record(z.string(), z.unknown()).default({}),
      }),
      request.body ?? {},
    );
    let row: RuntimeProfileRow;
    try {
      row = await insertRuntimeProfile(ctx, {
        orgId: principal.orgId,
        name: body.name,
        mode: body.mode,
        status: body.status ?? "active",
        resourceSpec: body.resource_spec,
        image: body.image,
        networkPolicyTemplateRef: body.network_policy_template_ref,
        storageSpec: body.storage_spec,
        quota: body.quota,
        securityContext: body.security_context,
        actorId: principal.userId,
        now: Date.now(),
      });
    } catch (error) {
      mapRepositoryError(error);
    }
    auditSuccess(ctx, request, principal, "runtime_profile.created", "runtime_profile", row.id, {
      mode: row.mode,
      status: row.status,
    });
    return reply.code(201).send(serializeRuntimeProfile(row));
  });

  app.patch("/api/v1/runtime-profiles/:id", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(idParams, request.params, "params");
    const current = await findRuntimeProfile(ctx, principal.orgId, id);
    if (!current) throw notFound("runtime profile not found");
    if (current.org_id === null) {
      denyTeamScope(ctx, request, principal, "runtime_profile", id, "platform", "platform_profile_read_only");
    }
    await requirePermission(ctx, request, principal, "app.deployment.manage", { type: "runtime_profile", id });
    const body = parseInput(
      z
        .object({
          name: z.string().trim().min(1).max(120).optional(),
          mode: z.enum(["shared", "dedicated"]).optional(),
          status: z.enum(["active", "inactive"]).optional(),
          resource_spec: z.record(z.string(), z.unknown()).optional(),
          image: z.string().trim().min(1).max(500).optional(),
          network_policy_template_ref: z.string().trim().min(1).max(200).optional(),
          storage_spec: z.record(z.string(), z.unknown()).optional(),
          quota: z.record(z.string(), z.unknown()).optional(),
          security_context: z.record(z.string(), z.unknown()).optional(),
        })
        .refine((value) => Object.keys(value).length > 0, { message: "at least one field is required" }),
      request.body ?? {},
    );
    let updated: RuntimeProfileRow | null;
    try {
      updated = await updateRuntimeProfile(ctx, {
        orgId: principal.orgId,
        id,
        name: body.name,
        mode: body.mode,
        status: body.status,
        resourceSpec: body.resource_spec,
        image: body.image,
        networkPolicyTemplateRef: body.network_policy_template_ref,
        storageSpec: body.storage_spec,
        quota: body.quota,
        securityContext: body.security_context,
        actorId: principal.userId,
        now: Date.now(),
      });
    } catch (error) {
      mapRepositoryError(error);
    }
    if (!updated) throw notFound("runtime profile not found");
    auditSuccess(ctx, request, principal, "runtime_profile.updated", "runtime_profile", id, {
      mode: updated.mode,
      status: updated.status,
    });
    return serializeRuntimeProfile(updated);
  });

  app.get("/api/v1/deployments", async (request) => {
    const principal = await requireSession(ctx, request);
    await requirePermission(ctx, request, principal, "app.deployment.read", { type: "deployment" });
    const query = parseInput(
      z.object({
        status: z
          .enum(["queued", "provisioning", "deploying", "running", "degraded", "stopped", "failed", "deleted"])
          .optional(),
        app_id: uuid.optional(),
        team_id: uuid.optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        offset: z.coerce.number().int().min(0).default(0),
      }),
      request.query ?? {},
      "query",
    );
    const role = canonicalRole(principal.role);
    const allTeams = role === "org_admin" || role === "auditor";
    if (query.team_id && !allTeams) {
      const team = await findTeam(ctx, principal.orgId, query.team_id);
      if (!team) throw notFound("team not found");
      await requireTeamMembership(ctx, request, principal, team.id, "team", team.id);
    }
    const teams = allTeams ? [] : await listTeamsForUser(ctx, principal.orgId, principal.userId);
    const result = await listDeployments(ctx, {
      orgId: principal.orgId,
      status: query.status,
      appId: query.app_id,
      teamId: query.team_id,
      teamIds: allTeams ? undefined : teams.map((team) => team.id),
      offset: query.offset ?? 0,
      limit: query.limit ?? 20,
    });
    return {
      items: result.rows.map(serializeDeployment),
      next_cursor: result.nextOffset === null ? null : String(result.nextOffset),
    };
  });

  app.post("/api/v1/apps/:id/deployments", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(appIdParams, request.params, "params");
    const requestId = requestIdFor(request);
    const application = await requireApplicationWrite(ctx, request, principal, id);
    assertApplicationDeployable(application);
    await requirePermission(ctx, request, principal, "app.deploy", { type: "application", id });
    const key = idempotencyKey(request);
    const body = parseInput(
      z.object({
        release_id: uuid,
        runtime_profile_id: uuid,
        mode: z.enum(["shared", "dedicated"]).optional(),
        quota: z.record(z.string(), z.unknown()).optional(),
        retention_policy: z.record(z.string(), z.unknown()).optional(),
      }),
      request.body ?? {},
    );
    const hash = payloadHash({
      app_id: id,
      release_id: body.release_id,
      runtime_profile_id: body.runtime_profile_id,
      mode: body.mode,
      quota: body.quota,
      retention_policy: body.retention_policy,
    });
    const replay = await findDeploymentByIdempotency(ctx, principal.orgId, id, key);
    if (replay) {
      if (replay.idempotency_hash !== hash) {
        throw new ApiError({ code: "idempotency_conflict", message: "idempotency key reused with a different deployment payload" });
      }
      reply.header("Idempotency-Replayed", "true");
      return reply.code(200).send(serializeDeployment(replay));
    }
    const release = await findRelease(ctx, principal.orgId, body.release_id);
    if (!release || release.kind !== "application" || release.resource_id !== id || release.status !== "published") {
      throw new ApiError({
        code: "precondition_failed",
        message: "deployments require a published release belonging to this application",
        reason: "release_not_published",
        details: { release_id: body.release_id },
      });
    }
    const profile = await findRuntimeProfile(ctx, principal.orgId, body.runtime_profile_id);
    const mode = body.mode ?? profile?.mode;
    if (!profile || profile.status !== "active" || mode !== profile.mode) {
      throw new ApiError({
        code: "precondition_failed",
        message: "deployments require an active runtime profile with a matching mode",
        reason: "runtime_profile_inactive",
        details: { runtime_profile_id: body.runtime_profile_id, mode },
      });
    }
    if (mode === "dedicated" && !(await hasActiveAppEntitlement(
      ctx.dbPort,
      principal.orgId,
      principal.userId,
      id,
      application.team_id,
    ))) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "authz.denied",
        resourceType: "deployment",
        resourceId: null,
        outcome: "denied",
        detail: { reason: "app_entitlement_required", app_id: id, team_id: application.team_id },
      });
      throw new ApiError({
        code: "forbidden",
        message: "an active app entitlement is required for dedicated deployment",
        reason: "app_entitlement_required",
        details: { apply_endpoint: "/api/v1/app-entitlements" },
      });
    }
    const quota = await deploymentQuota(ctx, principal.orgId, application.team_id);
    if (!quota || quota.teamUsed >= quota.teamLimit || quota.orgUsed >= quota.orgLimit) {
      throw new ApiError({
        code: "conflict",
        message: "deployment quota has no headroom",
        reason: "app_quota_exceeded",
        details: deploymentQuotaDetails(quota, principal.orgId, application.team_id),
      });
    }
    const auditId = randomId();
    let created: DeploymentWithNames;
    try {
      created = await insertDeployment(ctx, {
        orgId: principal.orgId,
        teamId: application.team_id,
        appId: id,
        releaseId: release.id,
        runtimeProfileId: profile.id,
        mode,
        quota: body.quota ?? jsonValue(profile.quota),
        retentionPolicy: body.retention_policy ?? {},
        idempotencyKey: key,
        idempotencyHash: hash,
        actorId: principal.userId,
        metadata: { audit_id: auditId },
        requestId,
        now: Date.now(),
      });
    } catch (error) {
      mapRepositoryError(error);
    }
    auditSuccess(ctx, request, principal, "deployment.created", "deployment", created.id, {
      app_id: id,
      release_id: release.id,
      runtime_profile_id: profile.id,
      mode,
      status: "queued",
    }, auditId);
    const final = await runProvision(ctx, created, principal.userId, requestId, auditId);
    return reply.code(201).send(serializeDeployment(final));
  });

  app.get("/api/v1/deployments/:id", async (request) => {
    const principal = await requireSession(ctx, request);
    const { id } = parseInput(deploymentParams, request.params, "params");
    const deployment = await requireDeploymentRead(ctx, request, principal, id);
    await requirePermission(ctx, request, principal, "app.deployment.read", { type: "deployment", id });
    return serializeDeployment(deployment);
  });

  app.get("/api/v1/deployments/:id/events", async (request) => {
    const principal = await requireSession(ctx, request);
    const { id } = parseInput(deploymentParams, request.params, "params");
    await requireDeploymentRead(ctx, request, principal, id);
    await requirePermission(ctx, request, principal, "app.deployment.read", { type: "deployment", id });
    const query = parseInput(
      z.object({
        after_seq: z.coerce.number().int().min(0).optional(),
        cursor: z.string().regex(/^\d+$/u).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
      }),
      request.query ?? {},
      "query",
    );
    const afterSeq = query.cursor ? Number(query.cursor) : query.after_seq ?? 0;
    const result = await listDeploymentEvents(ctx, principal.orgId, id, afterSeq, query.limit ?? 50);
    return {
      items: result.rows.map((row) => ({
        id: row.id,
        deployment_id: row.deployment_id,
        seq: Number(row.seq),
        from_status: row.from_status,
        to_status: row.to_status,
        reason: row.reason,
        actor_id: row.actor_id,
        metadata: jsonValue(row.metadata),
        request_id: (jsonValue(row.metadata) as Record<string, unknown>).request_id ?? null,
        audit_id: (jsonValue(row.metadata) as Record<string, unknown>).audit_id ?? null,
        created_at: toIso(row.created_at),
      })),
      next_cursor: result.nextCursor,
    };
  });

  app.post("/api/v1/deployments/:id/stop", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(deploymentParams, request.params, "params");
    const current = await requireDeploymentWrite(ctx, request, principal, id);
    await requirePermission(ctx, request, principal, "app.deployment.manage", { type: "deployment", id });
    requireDeploymentConfirmation(request, id, request.body);
    if (current.status === "stopped") {
      return serializeDeployment(current);
    }
    if (!["queued", "provisioning", "deploying", "running", "degraded"].includes(current.status)) {
      throw conflict("deployment cannot be stopped from its current state", "invalid_state_transition");
    }
    const auditId = randomId();
    const final = await runStop(ctx, current, principal.userId, requestIdFor(request), auditId);
    auditSuccess(ctx, request, principal, "deployment.stopped", "deployment", id, {
      from_status: current.status,
      status: final.status,
      failure_reason: final.failure_reason,
    }, auditId);
    return serializeDeployment(final);
  });

  app.post("/api/v1/deployments/:id/rollback", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(deploymentParams, request.params, "params");
    const requestId = requestIdFor(request);
    const current = await requireDeploymentWrite(ctx, request, principal, id);
    await requirePermission(ctx, request, principal, "app.deployment.manage", { type: "deployment", id });
    const application = await findApplication(ctx, principal.orgId, current.app_id);
    if (!application) throw notFound("application not found");
    assertApplicationDeployable(application);
    requireDeploymentConfirmation(request, id, request.body);
    const body = parseInput(
      z.object({
        release_id: uuid,
        runtime_profile_id: uuid.optional(),
      }),
      request.body ?? {},
    );
    const key = idempotencyKey(request);
    const hash = payloadHash({
      operation: "rollback",
      source_deployment_id: current.id,
      release_id: body.release_id,
      runtime_profile_id: body.runtime_profile_id ?? current.runtime_profile_id,
    });
    const existing = await findDeploymentByIdempotency(ctx, principal.orgId, current.app_id, key);
    if (existing) {
      if (existing.idempotency_hash !== hash) {
        throw new ApiError({ code: "idempotency_conflict", message: "idempotency key reused with a different rollback payload" });
      }
      return reply.code(200).send(serializeDeployment(existing));
    }
    const release = await findRelease(ctx, principal.orgId, body.release_id);
    if (
      !release ||
      release.kind !== "application" ||
      release.resource_id !== current.app_id ||
      release.status !== "published"
    ) {
      throw new ApiError({
        code: "precondition_failed",
        message: "rollback requires a published release belonging to this application",
        reason: "release_not_published",
        details: { release_id: body.release_id },
      });
    }
    if (Number(release.version) >= Number(current.release_version)) {
      throw conflict("rollback target must be an older release", "invalid_state_transition");
    }
    const profileId = body.runtime_profile_id ?? current.runtime_profile_id;
    const profile = await findRuntimeProfile(ctx, principal.orgId, profileId);
    if (!profile || profile.status !== "active" || profile.mode !== current.mode) {
      throw new ApiError({
        code: "precondition_failed",
        message: "rollback requires an active runtime profile with a matching mode",
        reason: "runtime_profile_inactive",
        details: { runtime_profile_id: profileId, mode: current.mode },
      });
    }
    if (
      current.mode === "dedicated" &&
      !(await hasActiveAppEntitlement(ctx.dbPort, principal.orgId, principal.userId, current.app_id, current.team_id))
    ) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "authz.denied",
        resourceType: "deployment",
        resourceId: current.id,
        outcome: "denied",
        detail: { reason: "app_entitlement_required", app_id: current.app_id, team_id: current.team_id },
      });
      throw new ApiError({
        code: "forbidden",
        message: "an active app entitlement is required for dedicated deployment",
        reason: "app_entitlement_required",
      });
    }
    const quota = await deploymentQuota(ctx, principal.orgId, current.team_id, current.id);
    if (!quota || quota.teamUsed >= quota.teamLimit || quota.orgUsed >= quota.orgLimit) {
      throw new ApiError({
        code: "conflict",
        message: "deployment quota has no headroom",
        reason: "app_quota_exceeded",
        details: deploymentQuotaDetails(quota, principal.orgId, current.team_id),
      });
    }
    const auditId = randomId();
    let created: DeploymentWithNames;
    try {
      created = await insertDeployment(ctx, {
        orgId: principal.orgId,
        teamId: current.team_id,
        appId: current.app_id,
        releaseId: release.id,
        runtimeProfileId: profile.id,
        mode: current.mode,
        quota: current.quota,
        retentionPolicy: current.retention_policy,
        idempotencyKey: key,
        idempotencyHash: hash,
        actorId: principal.userId,
        reason: "rollback",
        metadata: {
          rollback_from_deployment_id: current.id,
          previous_release_id: current.release_id,
          audit_id: auditId,
        },
        requestId,
        now: Date.now(),
      });
    } catch (error) {
      mapRepositoryError(error);
    }
    const final = await runProvision(ctx, created, principal.userId, requestId, auditId);
    if (
      ["running", "degraded"].includes(final.status) &&
      ["queued", "provisioning", "deploying", "running", "degraded"].includes(current.status)
    ) {
      await runStop(ctx, current, principal.userId, requestId, auditId);
    }
    auditSuccess(ctx, request, principal, "deployment.rollback", "deployment", final.id, {
      app_id: current.app_id,
      source_deployment_id: current.id,
      release_id: release.id,
      version: release.version,
      status: final.status,
      failure_reason: final.failure_reason,
    }, auditId);
    return reply.code(201).send(serializeDeployment(final));
  });

  app.post("/api/v1/deployments/:id/delete", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(deploymentParams, request.params, "params");
    const current = await requireDeploymentWrite(ctx, request, principal, id);
    await requirePermission(ctx, request, principal, "app.deployment.manage", { type: "deployment", id });
    requireDeploymentConfirmation(request, id, request.body);
    if (current.status === "deleted") return serializeDeployment(current);
    if (!["stopped", "failed"].includes(current.status)) {
      throw conflict("deployment must be stopped or failed before deletion", "invalid_state_transition");
    }
    assertRetentionAllowsDelete(current);
    const auditId = randomId();
    const final = await runDelete(ctx, current, principal.userId, requestIdFor(request), auditId);
    auditSuccess(ctx, request, principal, "deployment.deleted", "deployment", id, {
      from_status: current.status,
      status: final.status,
      failure_reason: final.failure_reason,
    }, auditId);
    return serializeDeployment(final);
  });

  app.post("/api/v1/deployments/:id/access-ticket", async (request) => {
    const principal = await requireSession(ctx, request);
    const { id } = parseInput(deploymentParams, request.params, "params");
    const deployment = await requireDeploymentRead(ctx, request, principal, id);
    await requirePermission(ctx, request, principal, "app.deployment.read", { type: "deployment", id });
    if (!["running", "degraded"].includes(deployment.status)) {
      throw conflict("access tickets require a running or degraded deployment", "deployment_state_conflict");
    }

    let observed;
    try {
      observed = await ctx.deploymentRunner.status(await deploymentRunnerRequest(ctx, deployment));
    } catch (error) {
      throw new ApiError({
        code: "orchestrator_unavailable",
        message: "deployment runner status is unavailable",
        details: { runner_error: error instanceof Error ? error.message : "deployment_runner_failed" },
      });
    }
    if (!["running", "degraded"].includes(observed.status)) {
      throw new ApiError({
        code: "orchestrator_unavailable",
        message: "deployment runner has not exposed a usable entrypoint",
        details: { runner_status: observed.status, runner_reason: observed.reason ?? null },
      });
    }

    const observedUrl = typeof observed.url === "string" && observed.url.trim() !== ""
      ? observed.url.trim()
      : null;
    const url = observedUrl ?? deployment.url;
    if (!url || url.trim() === "") {
      throw new ApiError({
        code: "orchestrator_unavailable",
        message: "deployment runner has not exposed a usable entrypoint",
        details: {
          runner_status: observed.status,
          runner_reason: observed.reason ?? null,
        },
      });
    }
    if (observedUrl && observedUrl !== deployment.url) {
      await updateDeploymentURL(ctx, {
        orgId: deployment.org_id,
        deploymentId: deployment.id,
        url: observedUrl,
        actorId: principal.userId,
        now: Date.now(),
      });
    }

    const issued = issueDeploymentTicket(ctx.env, principal, deployment.id);
    auditSuccess(ctx, request, principal, "deployment.access_ticket.issued", "deployment", id, {
      expires_at: issued.claims.exp,
      url,
    });
    return {
      deployment_id: deployment.id,
      url,
      access_ticket: issued.token,
      token: issued.token,
      expires_at: new Date(issued.claims.exp * 1000).toISOString(),
      expires_in: issued.expiresIn,
    };
  });

  app.get("/api/v1/app-entitlements", async (request) => {
    const principal = await requireSession(ctx, request);
    await requirePermission(ctx, request, principal, "app.entitlement.read", { type: "app_entitlement" });
    await expireAppEntitlements(ctx, principal.orgId, Date.now(), {
      requestId: requestIdFor(request),
    });
    const query = parseInput(
      z.object({
        state: z.enum(["pending", "approved", "rejected", "revoked", "expired"]).optional(),
        team_id: uuid.optional(),
        app_id: uuid.optional(),
        user_id: uuid.optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        offset: z.coerce.number().int().min(0).default(0),
      }),
      request.query ?? {},
      "query",
    );
    const role = canonicalRole(principal.role);
    let teamIds: string[] | undefined;
    let userId: string | undefined;
    if (role === "org_admin" || role === "auditor") {
      userId = query.user_id;
    } else if (role === "team_admin") {
      teamIds = await listAdminTeamIds(ctx, principal.orgId, principal.userId);
      if (query.team_id && !teamIds.includes(query.team_id)) {
        denyTeamScope(ctx, request, principal, "team", query.team_id, query.team_id, "team_scope");
      }
    } else {
      userId = principal.userId;
      if (query.team_id) {
        const team = await findTeam(ctx, principal.orgId, query.team_id);
        if (!team) throw notFound("team not found");
        if (!(await isTeamMember(ctx, principal.orgId, query.team_id, principal.userId))) {
          denyTeamScope(ctx, request, principal, "team", query.team_id, query.team_id, "team_membership_required");
        }
      }
    }
    const page = await listAppEntitlements(ctx, {
      orgId: principal.orgId,
      state: query.state,
      teamId: query.team_id,
      teamIds,
      userId,
      appId: query.app_id,
      offset: query.offset ?? 0,
      limit: query.limit ?? 20,
    });
    return {
      items: page.rows.map(serializeEntitlement),
      next_cursor: page.nextOffset === null ? null : String(page.nextOffset),
    };
  });

  app.post("/api/v1/app-entitlements", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "app.entitlement.apply", { type: "app_entitlement" });
    const body = parseInput(
      z.object({
        app_id: uuid,
        team_id: uuid.optional(),
        support_reason: z.string().trim().min(1).max(1000).optional(),
        expires_at: z.union([z.number().int().positive(), z.string().datetime()]).optional(),
      }),
      request.body ?? {},
    );
    const application = await findApplication(ctx, principal.orgId, body.app_id);
    if (!application) throw notFound("application not found");
    if (body.team_id && body.team_id !== application.team_id) {
      throw new ApiError({
        code: "validation_failed",
        message: "team_id must match the application team",
        details: { app_id: application.id, team_id: application.team_id },
      });
    }
    await requireTeamMembership(ctx, request, principal, application.team_id, "application", application.id);
    if (await findCurrentAppEntitlement(ctx, principal.orgId, principal.userId, application.id, application.team_id)) {
      throw conflict("an effective app entitlement already exists", "invalid_state_transition");
    }
    const expiresAt =
      typeof body.expires_at === "number"
        ? body.expires_at
        : body.expires_at
          ? Date.parse(body.expires_at)
          : null;
    if (expiresAt !== null && expiresAt <= Date.now()) {
      throw new ApiError({ code: "validation_failed", message: "expires_at must be in the future" });
    }
    const row = await insertAppEntitlement(ctx, {
      orgId: principal.orgId,
      userId: principal.userId,
      teamId: application.team_id,
      appId: application.id,
      supportReason: body.support_reason ?? null,
      expiresAt,
      now: Date.now(),
    });
    if (!row) throw conflict("an effective app entitlement already exists", "invalid_state_transition");
    auditSuccess(ctx, request, principal, "app_entitlement.requested", "app_entitlement", row.id, {
      app_id: row.app_id,
      team_id: row.team_id,
      user_id: row.user_id,
    });
    return reply.code(201).send(serializeEntitlement(row));
  });

  app.post("/api/v1/app-entitlements/:id/approve", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(idParams, request.params, "params");
    const body = parseInput(z.object({ reason: z.string().trim().max(500).optional() }), request.body ?? {});
    const row = await requireAppEntitlementDecisionScope(ctx, request, principal, id, "app.entitlement.approve");
    if (row.user_id === principal.userId) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "authz.denied",
        resourceType: "app_entitlement",
        resourceId: id,
        outcome: "denied",
        detail: { reason: "applicant_cannot_decide", team_id: row.team_id, user_id: row.user_id },
      });
      throw forbidden("the applicant cannot approve their own app entitlement", { reason: "applicant_cannot_decide" });
    }
    if (row.state !== "pending") throw conflict("only pending app entitlements can be approved", "invalid_state_transition");
    const updated = await decideAppEntitlement(ctx, {
      orgId: principal.orgId,
      id,
      state: "approved",
      actorId: principal.userId,
      reason: body.reason ?? null,
      now: Date.now(),
    });
    if (!updated) throw conflict("app entitlement state changed", "invalid_state_transition");
    auditSuccess(ctx, request, principal, "app_entitlement.approved", "app_entitlement", id, {
      team_id: updated.team_id,
      user_id: updated.user_id,
      reason: body.reason ?? null,
    });
    return serializeEntitlement(updated);
  });

  app.post("/api/v1/app-entitlements/:id/reject", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(idParams, request.params, "params");
    const body = parseInput(z.object({ reason: z.string().trim().max(500).optional() }), request.body ?? {});
    const row = await requireAppEntitlementDecisionScope(ctx, request, principal, id, "app.entitlement.approve");
    if (row.user_id === principal.userId) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "authz.denied",
        resourceType: "app_entitlement",
        resourceId: id,
        outcome: "denied",
        detail: { reason: "applicant_cannot_decide", team_id: row.team_id, user_id: row.user_id },
      });
      throw forbidden("the applicant cannot reject their own app entitlement", { reason: "applicant_cannot_decide" });
    }
    if (row.state !== "pending") throw conflict("only pending app entitlements can be rejected", "invalid_state_transition");
    const updated = await decideAppEntitlement(ctx, {
      orgId: principal.orgId,
      id,
      state: "rejected",
      actorId: principal.userId,
      reason: body.reason ?? null,
      now: Date.now(),
    });
    if (!updated) throw conflict("app entitlement state changed", "invalid_state_transition");
    auditSuccess(ctx, request, principal, "app_entitlement.rejected", "app_entitlement", id, {
      team_id: updated.team_id,
      user_id: updated.user_id,
      reason: body.reason ?? null,
    });
    return serializeEntitlement(updated);
  });

  app.post("/api/v1/app-entitlements/:id/revoke", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(idParams, request.params, "params");
    const body = parseInput(z.object({ reason: z.string().trim().min(1).max(500) }), request.body ?? {});
    await expireAppEntitlements(ctx, principal.orgId, Date.now(), {
      requestId: requestIdFor(request),
    });
    const row = await requireAppEntitlementDecisionScope(ctx, request, principal, id, "app.entitlement.revoke");
    if (row.state !== "approved") throw conflict("only approved app entitlements can be revoked", "invalid_state_transition");
    const updated = await revokeAppEntitlement(ctx, {
      orgId: principal.orgId,
      id,
      actorId: principal.userId,
      reason: body.reason,
      now: Date.now(),
    });
    if (!updated) throw conflict("app entitlement state changed", "invalid_state_transition");
    auditSuccess(ctx, request, principal, "app_entitlement.revoked", "app_entitlement", id, {
      team_id: updated.team_id,
      user_id: updated.user_id,
      reason: body.reason,
    });
    return serializeEntitlement(updated);
  });
}

async function requireAppEntitlementDecisionScope(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  id: string,
  permission: "app.entitlement.approve" | "app.entitlement.revoke",
): Promise<AppEntitlementWithNames> {
  const row = await findAppEntitlement(ctx, principal.orgId, id);
  if (!row) throw notFound("app entitlement not found");
  await requirePermission(ctx, request, principal, permission, { type: "app_entitlement", id });
  const role = canonicalRole(principal.role);
  if (role === "team_admin") {
    if (!(await isTeamAdmin(ctx, principal.orgId, row.team_id, principal.userId))) {
      denyTeamScope(ctx, request, principal, "app_entitlement", id, row.team_id, "team_scope");
    }
    return row;
  }
  if (role !== "org_admin") {
    denyTeamScope(ctx, request, principal, "app_entitlement", id, row.team_id, "team_scope");
  }
  return row;
}
