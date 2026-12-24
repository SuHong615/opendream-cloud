// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import type { Principal } from "../types";
import { ApiError, conflict, forbidden, notFound, unauthorized } from "../lib/errors";
import { canonicalRole } from "../lib/permissions";
import { safeEqual, sha256Hex } from "../lib/crypto";
import { findApplication, type ApplicationRow } from "../repositories/applications";
import { hasActiveAppEntitlement } from "../repositories/app-entitlements";
import { findDeployment, type DeploymentWithNames } from "../repositories/deployments";
import { findTeam, isTeamAdmin, isTeamMember, listAdminTeamIds } from "../repositories/teams";
import {
  cancelTask,
  createTaskRun,
  findLatestDeploymentForApp,
  findTask,
  insertTask,
  insertTaskArtifact,
  jsonValue,
  listTaskArtifacts,
  listTaskEvents,
  listTaskRuns,
  listTasks,
  TaskIdempotencyConflictError,
  TaskRunTransitionError,
  taskQuota,
  transitionTaskRun,
  type TaskArtifactRow,
  type TaskEventRow,
  type TaskRow,
  type TaskRunRow,
  type TaskState,
} from "../repositories/tasks";
import { auditFromRequest, requestIdFor } from "../services/audit";
import { requirePermission } from "../services/authz";
import { getPlatformDatabasePort } from "../db/platform-port";
import { parseInput, requireAnyPrincipal, requireCsrf, requireSession } from "./shared";

const uuid = z.string().uuid();
const taskParams = z.object({ id: uuid });
const runParams = z.object({ id: uuid });
const taskStateSchema = z.enum(["queued", "running", "succeeded", "failed", "cancelled"]);
const createRunCallbackStateSchema = z.enum(["running", "succeeded", "failed", "cancelled"]);

function toIso(value: number | null | undefined): string | null {
  return value === null || value === undefined ? null : new Date(value).toISOString();
}

function serializeTask(row: TaskRow, metadataOnly: boolean) {
  const task = {
    id: row.id,
    org_id: row.org_id,
    team_id: row.team_id,
    app_id: row.app_id,
    deployment_id: row.deployment_id,
    release_id: row.release_id,
    created_by: row.created_by,
    state: row.state,
    request_id: row.request_id,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
  return metadataOnly ? task : { ...task, input: jsonValue(row.input) };
}

function serializeRun(row: TaskRunRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    task_id: row.task_id,
    release_id: row.release_id,
    state: row.state,
    started_at: toIso(row.started_at),
    ended_at: toIso(row.ended_at),
    usage: jsonValue(row.usage),
    error: row.error,
    request_id: row.request_id,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

function serializeArtifact(row: TaskArtifactRow, metadataOnly: boolean) {
  return {
    id: row.id,
    run_id: row.run_id,
    task_id: row.task_id,
    org_id: row.org_id,
    kind: row.kind,
    ...(metadataOnly ? {} : { storage_ref: row.storage_ref }),
    sha256: row.sha256,
    size: Number(row.size),
    created_at: toIso(row.created_at),
  };
}

function serializeEvent(row: TaskEventRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    task_id: row.task_id,
    run_id: row.run_id,
    state: row.state,
    reason: row.reason,
    actor: { type: row.actor_type, id: row.actor_id },
    metadata: jsonValue(row.metadata),
    at: toIso(row.created_at),
    created_at: toIso(row.created_at),
  };
}

function isMetadataOnly(principal: Principal): boolean {
  return canonicalRole(principal.role) === "auditor";
}

function denyTaskScope(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  row: TaskRow,
  reason: string,
): never {
  auditFromRequest(ctx, {
    request,
    principal,
    action: "authz.denied",
    resourceType: "task",
    resourceId: row.id,
    outcome: "denied",
    detail: { role: principal.role, reason, team_id: row.team_id, created_by: row.created_by },
  });
  throw forbidden("task scope required", { reason: "authz_forbidden", detail_reason: reason });
}

async function requireTaskReadScope(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  row: TaskRow,
): Promise<void> {
  const role = canonicalRole(principal.role);
  if (role === "org_admin" || role === "auditor") return;
  if (role === "team_admin") {
    const teamIds = await listAdminTeamIds(ctx, principal.orgId, principal.userId);
    if (teamIds.includes(row.team_id)) return;
    denyTaskScope(ctx, request, principal, row, "team_scope");
  }
  if (row.created_by === principal.userId) return;
  denyTaskScope(ctx, request, principal, row, "owner_scope");
}

async function requireTaskWriteScope(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  row: TaskRow,
): Promise<void> {
  const role = canonicalRole(principal.role);
  if (role === "org_admin") return;
  if (role === "team_admin") {
    if (await isTeamAdmin(ctx, principal.orgId, row.team_id, principal.userId)) return;
    denyTaskScope(ctx, request, principal, row, "team_scope");
  }
  if (row.created_by === principal.userId) return;
  denyTaskScope(ctx, request, principal, row, "owner_scope");
}

async function requireQueryTeamScope(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  teamId: string,
): Promise<void> {
  const team = await findTeam(ctx, principal.orgId, teamId);
  if (!team) throw notFound("team not found");
  const role = canonicalRole(principal.role);
  if (role === "org_admin" || role === "auditor") return;
  if (role === "team_admin") {
    const teamIds = await listAdminTeamIds(ctx, principal.orgId, principal.userId);
    if (teamIds.includes(teamId)) return;
    auditFromRequest(ctx, {
      request,
      principal,
      action: "authz.denied",
      resourceType: "team",
      resourceId: teamId,
      outcome: "denied",
      detail: { role: principal.role, reason: "team_scope" },
    });
    throw forbidden("team scope required", { reason: "authz_forbidden", detail_reason: "team_scope" });
  }
  if (await isTeamMember(ctx, principal.orgId, teamId, principal.userId)) return;
  auditFromRequest(ctx, {
    request,
    principal,
    action: "authz.denied",
    resourceType: "team",
    resourceId: teamId,
    outcome: "denied",
    detail: { role: principal.role, reason: "team_membership_required" },
  });
  throw forbidden("team membership required", { reason: "authz_forbidden", detail_reason: "team_membership_required" });
}

async function requireCreateTeamScope(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  teamId: string,
): Promise<void> {
  const team = await findTeam(ctx, principal.orgId, teamId);
  if (!team) throw notFound("team not found");
  const role = canonicalRole(principal.role);
  if (role === "org_admin") return;
  if (await isTeamMember(ctx, principal.orgId, teamId, principal.userId)) return;
  auditFromRequest(ctx, {
    request,
    principal,
    action: "authz.denied",
    resourceType: "team",
    resourceId: teamId,
    outcome: "denied",
    detail: { role: principal.role, reason: "team_membership_required" },
  });
  throw forbidden("team membership required", { reason: "authz_forbidden", detail_reason: "team_membership_required" });
}

function denyEntitlement(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  app: ApplicationRow,
  teamId: string,
): never {
  auditFromRequest(ctx, {
    request,
    principal,
    action: "authz.denied",
    resourceType: "application",
    resourceId: app.id,
    outcome: "denied",
    detail: { reason: "app_entitlement_required", team_id: teamId },
  });
  throw new ApiError({
    code: "forbidden",
    message: "an active app entitlement is required to create a task",
    reason: "app_entitlement_required",
    details: { app_id: app.id, team_id: teamId, apply_endpoint: "/api/v1/app-entitlements" },
  });
}

function deploymentNotRunning(deploymentId: string | null, status: string | null): never {
  throw new ApiError({
    code: "conflict",
    message: "tasks require a running deployment",
    reason: "deployment_not_running",
    details: { deployment_id: deploymentId, status },
  });
}

function mapTaskRepositoryError(error: unknown): never {
  if (error instanceof TaskIdempotencyConflictError) {
    throw new ApiError({ code: "idempotency_conflict", message: error.message });
  }
  if (error instanceof TaskRunTransitionError) {
    throw conflict(error.message, "invalid_state_transition");
  }
  throw error;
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

function requireServiceToken(ctx: AppContext, request: FastifyRequest): void {
  if (!ctx.env.INTERNAL_SERVICE_TOKEN) throw notFound("route not found");
  const header = request.headers.authorization;
  const token = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token || !safeEqual(token, ctx.env.INTERNAL_SERVICE_TOKEN)) throw unauthorized("service token required");
}

async function lookupTaskOrgId(ctx: AppContext, taskId: string): Promise<string> {
  const row = await getPlatformDatabasePort(ctx).get<{ org_id: string }>(
    "SELECT org_id FROM tasks WHERE id = ?",
    [taskId],
  );
  if (!row) throw notFound("task not found");
  return row.org_id;
}

async function lookupRunOrgId(ctx: AppContext, runId: string): Promise<{ orgId: string; taskId: string }> {
  const row = await getPlatformDatabasePort(ctx).get<{ org_id: string; task_id: string }>(
    "SELECT org_id, task_id FROM task_runs WHERE id = ?",
    [runId],
  );
  if (!row) throw notFound("task run not found");
  return { orgId: row.org_id, taskId: row.task_id };
}

export function registerTaskRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.post("/api/v1/tasks", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const body = parseInput(
      z
        .object({
          app_id: uuid.optional(),
          deployment_id: uuid.optional(),
          team_id: uuid.optional(),
          input: z.unknown().optional(),
        })
        .refine((value) => Boolean(value.app_id) !== Boolean(value.deployment_id), {
          message: "exactly one of app_id or deployment_id is required",
        }),
      request.body ?? {},
    );
    const requestId = requestIdFor(request);
    // Permission gates precede resource lookup so unauthorized callers cannot probe
    // whether an application/deployment exists before the D3 gate is evaluated.
    await requirePermission(ctx, request, principal, "app.use", {
      type: "application",
      id: body.app_id ?? null,
    });
    await requirePermission(ctx, request, principal, "work.task.create", {
      type: "application",
      id: body.app_id ?? null,
    });

    let application: ApplicationRow | null = null;
    let deployment: DeploymentWithNames | null = null;
    if (body.deployment_id) {
      deployment = await findDeployment(ctx, principal.orgId, body.deployment_id);
      if (!deployment) throw notFound("deployment not found");
      application = await findApplication(ctx, principal.orgId, deployment.app_id);
      if (!application) throw notFound("application not found");
    } else {
      application = await findApplication(ctx, principal.orgId, body.app_id!);
      if (!application) throw notFound("application not found");
      const latest = await findLatestDeploymentForApp(ctx, principal.orgId, application.id);
      deployment = latest ? await findDeployment(ctx, principal.orgId, latest.id) : null;
    }

    const teamId = body.team_id ?? deployment?.team_id ?? application.team_id;
    await requireCreateTeamScope(ctx, request, principal, teamId);
    if (deployment && deployment.team_id !== teamId) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "authz.denied",
        resourceType: "task",
        resourceId: null,
        outcome: "denied",
        detail: { reason: "deployment_team_mismatch", deployment_id: deployment.id, team_id: teamId },
      });
      throw forbidden("team_id must match the deployment team", { reason: "authz_forbidden", detail_reason: "team_mismatch" });
    }

    const entitled = await hasActiveAppEntitlement(
      ctx.dbPort,
      principal.orgId,
      principal.userId,
      application.id,
      teamId,
    );
    if (!entitled) denyEntitlement(ctx, request, principal, application, teamId);

    if (!deployment || deployment.status !== "running") {
      deploymentNotRunning(deployment?.id ?? null, deployment?.status ?? null);
    }

    const quota = await taskQuota(ctx, principal.orgId, teamId);
    if (quota.teamUsed >= quota.teamLimit || quota.orgUsed >= quota.orgLimit) {
      throw new ApiError({
        code: "conflict",
        message: "task quota has no headroom",
        reason: "task_quota_exceeded",
        details: {
          org_id: principal.orgId,
          team_id: teamId,
          team_used: quota.teamUsed,
          team_limit: quota.teamLimit,
          org_used: quota.orgUsed,
          org_limit: quota.orgLimit,
        },
      });
    }

    const task = await insertTask(ctx, {
      orgId: principal.orgId,
      teamId,
      appId: application.id,
      deploymentId: deployment.id,
      releaseId: deployment.release_id,
      createdBy: principal.userId,
      taskInput: body.input ?? {},
      requestId,
      now: Date.now(),
    });
    return reply.code(201).send(serializeTask(task, false));
  });

  app.get("/api/v1/tasks", async (request) => {
    // Read-only workbench surface accepts the device token (odc_) in addition to the session.
    const principal = await requireAnyPrincipal(ctx, request);
    await requirePermission(ctx, request, principal, "work.task.read", { type: "task" });
    const query = parseInput(
      z.object({
        state: taskStateSchema.optional(),
        app_id: uuid.optional(),
        deployment_id: uuid.optional(),
        team_id: uuid.optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        offset: z.coerce.number().int().min(0).default(0),
      }),
      request.query ?? {},
      "query",
    );
    const role = canonicalRole(principal.role);
    if (query.team_id) await requireQueryTeamScope(ctx, request, principal, query.team_id);
    const teamIds = role === "team_admin" && !query.team_id
      ? await listAdminTeamIds(ctx, principal.orgId, principal.userId)
      : undefined;
    const result = await listTasks(ctx, {
      orgId: principal.orgId,
      ownerId: role === "builder" || role === "viewer" ? principal.userId : undefined,
      teamId: query.team_id,
      teamIds,
      state: query.state,
      appId: query.app_id,
      deploymentId: query.deployment_id,
      offset: query.offset ?? 0,
      limit: query.limit ?? 20,
    });
    return {
      items: result.rows.map((row) => serializeTask(row, isMetadataOnly(principal))),
      next_cursor: result.nextOffset === null ? null : String(result.nextOffset),
    };
  });

  app.get("/api/v1/tasks/:id", async (request) => {
    const principal = await requireSession(ctx, request);
    const { id } = parseInput(taskParams, request.params, "params");
    const row = await findTask(ctx, principal.orgId, id);
    if (!row) throw notFound("task not found");
    await requirePermission(ctx, request, principal, "work.task.read", { type: "task", id });
    await requirePermission(ctx, request, principal, "work.artifact.read", { type: "task", id });
    await requireTaskReadScope(ctx, request, principal, row);
    const [runs, artifacts, events] = await Promise.all([
      listTaskRuns(ctx, principal.orgId, row.id),
      listTaskArtifacts(ctx, principal.orgId, row.id),
      listTaskEvents(ctx, principal.orgId, row.id),
    ]);
    const metadataOnly = isMetadataOnly(principal);
    return {
      ...serializeTask(row, metadataOnly),
      runs: runs.map(serializeRun),
      artifacts: artifacts.map((artifact) => serializeArtifact(artifact, metadataOnly)),
      events: events.map(serializeEvent),
    };
  });

  app.post("/api/v1/tasks/:id/cancel", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { id } = parseInput(taskParams, request.params, "params");
    const row = await findTask(ctx, principal.orgId, id);
    if (!row) throw notFound("task not found");
    await requirePermission(ctx, request, principal, "work.task.cancel", { type: "task", id });
    await requireTaskWriteScope(ctx, request, principal, row);
    let result: Awaited<ReturnType<typeof cancelTask>>;
    try {
      result = await cancelTask(ctx, {
        orgId: principal.orgId,
        taskId: id,
        actorId: principal.userId,
        requestId: requestIdFor(request),
        now: Date.now(),
      });
    } catch (error) {
      mapTaskRepositoryError(error);
    }
    if (!result) throw notFound("task not found");
    return {
      ...serializeTask(result.task, false),
      runs: result.runs.map(serializeRun),
      cancelled: result.changed,
    };
  });

  app.post("/internal/tasks/:id/runs", async (request, reply) => {
    requireServiceToken(ctx, request);
    const { id } = parseInput(taskParams, request.params, "params");
    const key = idempotencyKey(request);
    const orgId = await lookupTaskOrgId(ctx, id);
    let created: Awaited<ReturnType<typeof createTaskRun>>;
    try {
      created = await createTaskRun(ctx, {
        orgId,
        taskId: id,
        idempotencyKey: key,
        idempotencyHash: payloadHash({ task_id: id, body: request.body ?? {} }),
        requestId: requestIdFor(request),
        now: Date.now(),
      });
    } catch (error) {
      mapTaskRepositoryError(error);
    }
    if (created.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(created.replayed ? 200 : 201).send(serializeRun(created.run));
  });

  app.post("/internal/runs/:id/status", async (request, reply) => {
    requireServiceToken(ctx, request);
    const { id } = parseInput(runParams, request.params, "params");
    const key = idempotencyKey(request);
    const body = parseInput(
      z.object({
        state: createRunCallbackStateSchema,
        usage: z.unknown().optional(),
        error: z.string().max(4000).nullish(),
        started_at: z.number().int().nonnegative().nullish(),
        ended_at: z.number().int().nonnegative().nullish(),
      }),
      request.body ?? {},
    );
    const { orgId } = await lookupRunOrgId(ctx, id);
    let transitioned: Awaited<ReturnType<typeof transitionTaskRun>>;
    try {
      transitioned = await transitionTaskRun(ctx, {
        orgId,
        runId: id,
        state: body.state,
        usage: body.usage,
        error: body.error,
        startedAt: body.started_at,
        endedAt: body.ended_at,
        idempotencyKey: key,
        idempotencyHash: payloadHash({ run_id: id, body }),
        requestId: requestIdFor(request),
        now: Date.now(),
      });
    } catch (error) {
      mapTaskRepositoryError(error);
    }
    if (!transitioned) throw notFound("task run not found");
    if (transitioned.replayed) reply.header("Idempotency-Replayed", "true");
    return {
      run: serializeRun(transitioned.run),
      task_state: transitioned.taskState,
      replayed: transitioned.replayed,
    };
  });

  app.post("/internal/runs/:id/artifacts", async (request, reply) => {
    requireServiceToken(ctx, request);
    const { id } = parseInput(runParams, request.params, "params");
    const key = idempotencyKey(request);
    const body = parseInput(
      z.object({
        kind: z.string().trim().min(1).max(100),
        storage_ref: z.string().trim().min(1).max(1000),
        sha256: z.string().regex(/^[a-f0-9]{64}$/u),
        size: z.number().int().nonnegative(),
      }),
      request.body ?? {},
    );
    const { orgId } = await lookupRunOrgId(ctx, id);
    let created: Awaited<ReturnType<typeof insertTaskArtifact>>;
    try {
      created = await insertTaskArtifact(ctx, {
        orgId,
        runId: id,
        kind: body.kind,
        storageRef: body.storage_ref,
        sha256: body.sha256,
        size: body.size,
        idempotencyKey: key,
        idempotencyHash: payloadHash({ run_id: id, body }),
        requestId: requestIdFor(request),
        now: Date.now(),
      });
    } catch (error) {
      mapTaskRepositoryError(error);
    }
    if (created.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(created.replayed ? 200 : 201).send(serializeArtifact(created.artifact, false));
  });
}