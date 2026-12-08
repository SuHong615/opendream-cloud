// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import { currentTenantScope, type DatabasePort } from "../db/port";
import { randomId } from "../lib/crypto";
import { writeAuditInTransaction } from "../services/audit";

export const TASK_STATES = ["queued", "running", "succeeded", "failed", "cancelled"] as const;
export type TaskState = (typeof TASK_STATES)[number];

export interface TaskRow {
  id: string;
  org_id: string;
  team_id: string;
  app_id: string;
  deployment_id: string;
  release_id: string;
  created_by: string;
  state: TaskState;
  input: unknown;
  request_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface TaskRunRow {
  id: string;
  org_id: string;
  task_id: string;
  release_id: string;
  state: TaskState;
  started_at: number | null;
  ended_at: number | null;
  usage: unknown;
  error: string | null;
  idempotency_key: string | null;
  idempotency_hash: string | null;
  request_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface TaskArtifactRow {
  id: string;
  run_id: string;
  task_id: string;
  org_id: string;
  kind: string;
  storage_ref: string;
  sha256: string;
  size: number;
  idempotency_key: string | null;
  idempotency_hash: string | null;
  created_at: number;
}

export interface TaskEventRow {
  id: string;
  org_id: string;
  task_id: string;
  run_id: string | null;
  state: TaskState;
  reason: string | null;
  actor_type: "user" | "service" | "system";
  actor_id: string | null;
  metadata: unknown;
  idempotency_key: string | null;
  created_at: number;
}

export class TaskIdempotencyConflictError extends Error {
  readonly code = "idempotency_conflict";
}

export class TaskRunTransitionError extends Error {
  readonly code = "invalid_state_transition";
}

export function jsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/**
 * Run a repository read in the tenant scope.
 *
 * PostgreSQL `opencode_app` has NOBYPASSRLS; a query executed without `app.org_id` sees zero
 * rows on every FORCE RLS table. Session-authenticated requests enter a tenant scope in
 * `app.ts`, but service-token callbacks (`/internal/...`) have no session, so every read that
 * can be reached from those routes must bind the GUC explicitly. Callers that are already
 * inside a `withTenant()` transaction reuse its bound client instead of opening another one.
 */
async function tenantRead<T>(
  ctx: AppContext,
  orgId: string,
  fn: (db: DatabasePort) => Promise<T>,
  userId?: string,
): Promise<T> {
  if (currentTenantScope()?.client) return fn(ctx.dbPort);
  if (ctx.dbPort.dialect !== "postgres") return fn(ctx.dbPort);
  return ctx.dbPort.withTenant(orgId, fn, { userId });
}

export async function findTask(ctx: AppContext, orgId: string, id: string): Promise<TaskRow | null> {
  return tenantRead(ctx, orgId, (db) => db.get<TaskRow>("SELECT * FROM tasks WHERE org_id = ? AND id = ?", [orgId, id]));
}

export async function findTaskRun(ctx: AppContext, orgId: string, id: string): Promise<TaskRunRow | null> {
  return tenantRead(ctx, orgId, (db) => db.get<TaskRunRow>("SELECT * FROM task_runs WHERE org_id = ? AND id = ?", [orgId, id]));
}

export async function findTaskRunByIdempotency(
  ctx: AppContext,
  orgId: string,
  taskId: string,
  key: string,
): Promise<TaskRunRow | null> {
  return tenantRead(ctx, orgId, (db) =>
    db.get<TaskRunRow>(
      "SELECT * FROM task_runs WHERE org_id = ? AND task_id = ? AND idempotency_key = ?",
      [orgId, taskId, key],
    ),
  );
}

export async function findTaskArtifactByIdempotency(
  ctx: AppContext,
  orgId: string,
  runId: string,
  key: string,
): Promise<TaskArtifactRow | null> {
  return tenantRead(ctx, orgId, (db) =>
    db.get<TaskArtifactRow>(
      "SELECT * FROM task_artifacts WHERE org_id = ? AND run_id = ? AND idempotency_key = ?",
      [orgId, runId, key],
    ),
  );
}

export async function findLatestDeploymentForApp(
  ctx: AppContext,
  orgId: string,
  appId: string,
): Promise<{
  id: string;
  org_id: string;
  team_id: string;
  app_id: string;
  release_id: string;
  status: string;
  created_at: number;
} | null> {
  return tenantRead(ctx, orgId, (db) =>
    db.get(
      `SELECT id, org_id, team_id, app_id, release_id, status, created_at
         FROM deployments WHERE org_id = ? AND app_id = ?
         ORDER BY created_at DESC, id DESC LIMIT 1`,
      [orgId, appId],
    ),
  );
}

export async function taskQuota(
  ctx: AppContext,
  orgId: string,
  teamId: string,
): Promise<{ teamUsed: number; orgUsed: number; teamLimit: number; orgLimit: number }> {
  return tenantRead(ctx, orgId, async (db) => {
    const [teamQuota, orgQuota, team, org] = await Promise.all([
      db.get<{ tasks: number | string }>("SELECT tasks FROM team_quotas WHERE org_id = ? AND team_id = ?", [orgId, teamId]),
      db.get<{ tasks: number | string }>("SELECT tasks FROM org_quotas WHERE org_id = ?", [orgId]),
      db.get<{ c: number | string }>(
        "SELECT COUNT(*) AS c FROM tasks WHERE org_id = ? AND team_id = ? AND state IN ('queued','running')",
        [orgId, teamId],
      ),
      db.get<{ c: number | string }>(
        "SELECT COUNT(*) AS c FROM tasks WHERE org_id = ? AND state IN ('queued','running')",
        [orgId],
      ),
    ]);
    return {
      teamUsed: Number(team?.c ?? 0),
      orgUsed: Number(org?.c ?? 0),
      teamLimit: Number(teamQuota?.tasks ?? 100),
      orgLimit: Number(orgQuota?.tasks ?? 100),
    };
  });
}

export async function insertTask(
  ctx: AppContext,
  input: {
    orgId: string;
    teamId: string;
    appId: string;
    deploymentId: string;
    releaseId: string;
    createdBy: string;
    taskInput: unknown;
    requestId: string;
    now: number;
  },
): Promise<TaskRow> {
  const id = randomId();
  const row = await ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      await tx.run(
        `INSERT INTO tasks
          (id, org_id, team_id, app_id, deployment_id, release_id, created_by, state, input, request_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
        [
          id,
          input.orgId,
          input.teamId,
          input.appId,
          input.deploymentId,
          input.releaseId,
          input.createdBy,
          JSON.stringify(input.taskInput ?? {}),
          input.requestId,
          input.now,
          input.now,
        ],
      );
      await appendTaskEvent(tx, {
        orgId: input.orgId,
        taskId: id,
        runId: null,
        state: "queued",
        reason: "task.created",
        actorType: "user",
        actorId: input.createdBy,
        metadata: {
          request_id: input.requestId,
          app_id: input.appId,
          deployment_id: input.deploymentId,
          release_id: input.releaseId,
        },
        idempotencyKey: null,
        now: input.now,
      });
      await writeAuditInTransaction(tx, {
        orgId: input.orgId,
        actorType: "user",
        actorId: input.createdBy,
        action: "work.task.created",
        resourceType: "task",
        resourceId: id,
        outcome: "success",
        detail: {
          app_id: input.appId,
          deployment_id: input.deploymentId,
          release_id: input.releaseId,
          team_id: input.teamId,
        },
        requestId: input.requestId,
      });
      // Return the inserted row from inside the tenant transaction: reading it after COMMIT
      // would require a second app.org_id binding and silently return NULL under FORCE RLS.
      return tx.get<TaskRow>("SELECT * FROM tasks WHERE org_id = ? AND id = ?", [input.orgId, id]);
    },
    { userId: input.createdBy },
  );
  if (!row) throw new Error("task insert failed");
  return row;
}

export async function listTasks(
  ctx: AppContext,
  input: {
    orgId: string;
    ownerId?: string;
    teamId?: string;
    teamIds?: string[];
    state?: TaskState;
    appId?: string;
    deploymentId?: string;
    offset: number;
    limit: number;
  },
): Promise<{ rows: TaskRow[]; nextOffset: number | null }> {
  const where = ["org_id = ?"];
  const params: unknown[] = [input.orgId];
  if (input.ownerId) {
    where.push("created_by = ?");
    params.push(input.ownerId);
  }
  if (input.teamId) {
    where.push("team_id = ?");
    params.push(input.teamId);
  }
  if (input.teamIds) {
    if (input.teamIds.length === 0) return { rows: [], nextOffset: null };
    where.push(`team_id IN (${input.teamIds.map(() => "?").join(",")})`);
    params.push(...input.teamIds);
  }
  if (input.state) {
    where.push("state = ?");
    params.push(input.state);
  }
  if (input.appId) {
    where.push("app_id = ?");
    params.push(input.appId);
  }
  if (input.deploymentId) {
    where.push("deployment_id = ?");
    params.push(input.deploymentId);
  }
  params.push(input.limit + 1, input.offset);
  const rows = await tenantRead(ctx, input.orgId, (db) =>
    db.all<TaskRow>(
      `SELECT * FROM tasks WHERE ${where.join(" AND ")}
        ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      params,
    ),
  );
  const more = rows.length > input.limit;
  return { rows: more ? rows.slice(0, input.limit) : rows, nextOffset: more ? input.offset + input.limit : null };
}

export async function listTaskRuns(ctx: AppContext, orgId: string, taskId: string): Promise<TaskRunRow[]> {
  return tenantRead(ctx, orgId, (db) =>
    db.all<TaskRunRow>(
      "SELECT * FROM task_runs WHERE org_id = ? AND task_id = ? ORDER BY created_at ASC, id ASC",
      [orgId, taskId],
    ),
  );
}

export async function listTaskArtifacts(ctx: AppContext, orgId: string, taskId: string): Promise<TaskArtifactRow[]> {
  return tenantRead(ctx, orgId, (db) =>
    db.all<TaskArtifactRow>(
      "SELECT * FROM task_artifacts WHERE org_id = ? AND task_id = ? ORDER BY created_at ASC, id ASC",
      [orgId, taskId],
    ),
  );
}

export async function listTaskEvents(ctx: AppContext, orgId: string, taskId: string): Promise<TaskEventRow[]> {
  return tenantRead(ctx, orgId, (db) =>
    db.all<TaskEventRow>(
      "SELECT * FROM task_events WHERE org_id = ? AND task_id = ? ORDER BY created_at ASC, id ASC",
      [orgId, taskId],
    ),
  );
}

export async function cancelTask(
  ctx: AppContext,
  input: { orgId: string; taskId: string; actorId: string; requestId: string; now: number },
): Promise<{ task: TaskRow; runs: TaskRunRow[]; changed: boolean } | null> {
  return ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      const task = await tx.get<TaskRow>("SELECT * FROM tasks WHERE org_id = ? AND id = ?", [input.orgId, input.taskId]);
      if (!task) return null;
      const existingRuns = await tx.all<TaskRunRow>(
        "SELECT * FROM task_runs WHERE org_id = ? AND task_id = ? ORDER BY created_at ASC, id ASC",
        [input.orgId, input.taskId],
      );
      if (task.state === "cancelled") return { task, runs: existingRuns, changed: false };
      if (task.state !== "queued" && task.state !== "running") {
        throw new TaskRunTransitionError("task cannot be cancelled from its current state");
      }
      const update = await tx.run(
        "UPDATE tasks SET state = 'cancelled', updated_at = ? WHERE org_id = ? AND id = ? AND state IN ('queued','running')",
        [input.now, input.orgId, input.taskId],
      );
      if (update.changes !== 1) throw new TaskRunTransitionError("task state changed concurrently");
      const active = existingRuns.filter((run) => run.state === "queued" || run.state === "running");
      for (const run of active) {
        await tx.run(
          "UPDATE task_runs SET state = 'cancelled', updated_at = ? WHERE org_id = ? AND id = ? AND state IN ('queued','running')",
          [input.now, input.orgId, run.id],
        );
        await appendTaskEvent(tx, {
          orgId: input.orgId,
          taskId: input.taskId,
          runId: run.id,
          state: "cancelled",
          reason: "task_cancelled",
          actorType: "user",
          actorId: input.actorId,
          metadata: { from_state: run.state, request_id: input.requestId },
          idempotencyKey: `task-cancel:${input.taskId}`,
          now: input.now,
        });
        await writeAuditInTransaction(tx, {
          orgId: input.orgId,
          actorType: "user",
          actorId: input.actorId,
          action: "work.run.cancelled",
          resourceType: "task_run",
          resourceId: run.id,
          outcome: "success",
          detail: { task_id: input.taskId, from_state: run.state, reason: "task_cancelled" },
          requestId: input.requestId,
        });
      }
      await appendTaskEvent(tx, {
        orgId: input.orgId,
        taskId: input.taskId,
        runId: null,
        state: "cancelled",
        reason: "task_cancelled",
        actorType: "user",
        actorId: input.actorId,
        metadata: { from_state: task.state, request_id: input.requestId },
        idempotencyKey: null,
        now: input.now,
      });
      await writeAuditInTransaction(tx, {
        orgId: input.orgId,
        actorType: "user",
        actorId: input.actorId,
        action: "work.task.cancelled",
        resourceType: "task",
        resourceId: input.taskId,
        outcome: "success",
        detail: { from_state: task.state, cancelled_runs: active.length },
        requestId: input.requestId,
      });
      return {
        task: (await tx.get<TaskRow>("SELECT * FROM tasks WHERE org_id = ? AND id = ?", [input.orgId, input.taskId]))!,
        runs: await tx.all<TaskRunRow>(
          "SELECT * FROM task_runs WHERE org_id = ? AND task_id = ? ORDER BY created_at ASC, id ASC",
          [input.orgId, input.taskId],
        ),
        changed: true,
      };
    },
    { userId: input.actorId },
  );
}

export async function createTaskRun(
  ctx: AppContext,
  input: {
    orgId: string;
    taskId: string;
    idempotencyKey: string;
    idempotencyHash: string;
    requestId: string;
    now: number;
  },
): Promise<{ run: TaskRunRow; replayed: boolean }> {
  const existing = await findTaskRunByIdempotency(ctx, input.orgId, input.taskId, input.idempotencyKey);
  if (existing) {
    if (existing.idempotency_hash !== input.idempotencyHash) {
      throw new TaskIdempotencyConflictError("idempotency key reused with a different run payload");
    }
    return { run: existing, replayed: true };
  }
  const id = randomId();
  let created: TaskRunRow | null = null;
  try {
    created = await ctx.dbPort.withTenant(
      input.orgId,
      async (tx) => {
        const task = await tx.get<TaskRow>("SELECT * FROM tasks WHERE org_id = ? AND id = ?", [input.orgId, input.taskId]);
        if (!task) throw new Error("task not found");
        if (task.state === "cancelled" || task.state === "succeeded" || task.state === "failed") {
          throw new TaskRunTransitionError("task is not accepting runs");
        }
        await tx.run(
          `INSERT INTO task_runs
            (id, org_id, task_id, release_id, state, usage, idempotency_key, idempotency_hash, request_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)`,
          [id, input.orgId, input.taskId, task.release_id, "{}", input.idempotencyKey, input.idempotencyHash, input.requestId, input.now, input.now],
        );
        await appendTaskEvent(tx, {
          orgId: input.orgId,
          taskId: input.taskId,
          runId: id,
          state: "queued",
          reason: "run.queued",
          actorType: "service",
          actorId: null,
          metadata: { from_state: null, request_id: input.requestId, idempotency_hash: input.idempotencyHash },
          idempotencyKey: `run-created:${input.idempotencyKey}`,
          now: input.now,
        });
        await writeAuditInTransaction(tx, {
          orgId: input.orgId,
          actorType: "service",
          action: "work.run.queued",
          resourceType: "task_run",
          resourceId: id,
          outcome: "success",
          detail: { task_id: input.taskId, release_id: task.release_id },
          requestId: input.requestId,
        });
        // The run row must come back from the same tenant transaction. Reading it after
        // COMMIT from the request-scoped port returns NULL under FORCE RLS for service-token
        // callbacks (no session), which previously crashed serializeRun and lost the run id.
        return tx.get<TaskRunRow>("SELECT * FROM task_runs WHERE org_id = ? AND id = ?", [input.orgId, id]);
      },
      { userId: undefined },
    );
  } catch (error) {
    const concurrent = await findTaskRunByIdempotency(ctx, input.orgId, input.taskId, input.idempotencyKey);
    if (concurrent) {
      if (concurrent.idempotency_hash !== input.idempotencyHash) {
        throw new TaskIdempotencyConflictError("idempotency key reused with a different run payload");
      }
      return { run: concurrent, replayed: true };
    }
    throw error;
  }
  if (!created) throw new Error("task run insert failed");
  return { run: created, replayed: false };
}

const RUN_TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
  queued: ["running", "succeeded", "failed", "cancelled"],
  running: ["succeeded", "failed", "cancelled"],
  cancelled: ["succeeded", "failed"],
  succeeded: [],
  failed: [],
};

export async function transitionTaskRun(
  ctx: AppContext,
  input: {
    orgId: string;
    runId: string;
    state: TaskState;
    usage?: unknown;
    error?: string | null;
    startedAt?: number | null;
    endedAt?: number | null;
    idempotencyKey: string;
    idempotencyHash: string;
    requestId: string;
    now: number;
  },
): Promise<{ run: TaskRunRow; taskState: TaskState; replayed: boolean; changed: boolean } | null> {
  return ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      const run = await tx.get<TaskRunRow>(
        "SELECT * FROM task_runs WHERE org_id = ? AND id = ?",
        [input.orgId, input.runId],
      );
      if (!run) return null;
      const prior = await tx.get<TaskEventRow>(
        "SELECT * FROM task_events WHERE org_id = ? AND run_id = ? AND idempotency_key = ?",
        [input.orgId, input.runId, input.idempotencyKey],
      );
      if (prior) {
        const meta = jsonValue(prior.metadata) as Record<string, unknown> | null;
        if (meta?.idempotency_hash !== input.idempotencyHash) {
          throw new TaskIdempotencyConflictError("idempotency key reused with a different status payload");
        }
        const task = (await tx.get<TaskRow>("SELECT * FROM tasks WHERE org_id = ? AND id = ?", [input.orgId, run.task_id]))!;
        return { run, taskState: task.state, replayed: true, changed: false };
      }
      if (run.state !== input.state && !RUN_TRANSITIONS[run.state].includes(input.state)) {
        throw new TaskRunTransitionError(`run cannot transition from ${run.state} to ${input.state}`);
      }
      const changed = run.state !== input.state;
      const startedAt = input.startedAt === undefined
        ? (run.started_at ?? (input.state === "running" ? input.now : null))
        : input.startedAt;
      const endedAt = input.endedAt === undefined
        ? (["succeeded", "failed", "cancelled"].includes(input.state) ? input.now : run.ended_at)
        : input.endedAt;
      const usage = input.usage === undefined ? run.usage : input.usage;
      const error = input.error === undefined ? run.error : input.error;
      if (changed) {
        const updated = await tx.run(
          `UPDATE task_runs SET state = ?, started_at = ?, ended_at = ?, usage = ?, error = ?, updated_at = ?
            WHERE org_id = ? AND id = ? AND state = ?`,
          [input.state, startedAt, endedAt, JSON.stringify(usage ?? {}), error, input.now, input.orgId, input.runId, run.state],
        );
        if (updated.changes !== 1) throw new TaskRunTransitionError("run state changed concurrently");
      }
      const task = (await tx.get<TaskRow>("SELECT * FROM tasks WHERE org_id = ? AND id = ?", [input.orgId, run.task_id]))!;
      let taskState = task.state;
      if (changed && task.state !== "cancelled" && input.state !== "queued") {
        taskState = input.state;
        await tx.run("UPDATE tasks SET state = ?, updated_at = ? WHERE org_id = ? AND id = ?", [
          taskState,
          input.now,
          input.orgId,
          task.id,
        ]);
      }
      await appendTaskEvent(tx, {
        orgId: input.orgId,
        taskId: run.task_id,
        runId: run.id,
        state: input.state,
        reason: input.state === "failed" ? "run.failed" : `run.${input.state}`,
        actorType: "service",
        actorId: null,
        metadata: {
          from_state: run.state,
          request_id: input.requestId,
          idempotency_hash: input.idempotencyHash,
          ...(error ? { error } : {}),
        },
        idempotencyKey: input.idempotencyKey,
        now: input.now,
      });
      if (changed || taskState !== task.state) {
        await writeAuditInTransaction(tx, {
          orgId: input.orgId,
          actorType: "service",
          action: `work.run.${input.state}`,
          resourceType: "task_run",
          resourceId: run.id,
          outcome: input.state === "failed" ? "error" : "success",
          detail: { task_id: run.task_id, from_state: run.state, to_state: input.state, task_state: taskState },
          requestId: input.requestId,
        });
      }
      return {
        run: (await tx.get<TaskRunRow>("SELECT * FROM task_runs WHERE org_id = ? AND id = ?", [input.orgId, input.runId]))!,
        taskState,
        replayed: false,
        changed,
      };
    },
    { userId: undefined },
  );
}

export async function insertTaskArtifact(
  ctx: AppContext,
  input: {
    orgId: string;
    runId: string;
    kind: string;
    storageRef: string;
    sha256: string;
    size: number;
    idempotencyKey: string;
    idempotencyHash: string;
    requestId: string;
    now: number;
  },
): Promise<{ artifact: TaskArtifactRow; replayed: boolean }> {
  const existing = await findTaskArtifactByIdempotency(ctx, input.orgId, input.runId, input.idempotencyKey);
  if (existing) {
    if (existing.idempotency_hash !== input.idempotencyHash) {
      throw new TaskIdempotencyConflictError("idempotency key reused with a different artifact payload");
    }
    return { artifact: existing, replayed: true };
  }
  const id = randomId();
  let artifact: TaskArtifactRow | null = null;
  try {
    artifact = await ctx.dbPort.withTenant(
      input.orgId,
      async (tx) => {
        const run = await tx.get<TaskRunRow>("SELECT * FROM task_runs WHERE org_id = ? AND id = ?", [input.orgId, input.runId]);
        if (!run) throw new Error("run not found");
        await tx.run(
          `INSERT INTO task_artifacts
            (id, run_id, task_id, org_id, kind, storage_ref, sha256, size, idempotency_key, idempotency_hash, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, input.runId, run.task_id, input.orgId, input.kind, input.storageRef, input.sha256, input.size, input.idempotencyKey, input.idempotencyHash, input.now],
        );
        await writeAuditInTransaction(tx, {
          orgId: input.orgId,
          actorType: "service",
          action: "work.artifact.created",
          resourceType: "task_artifact",
          resourceId: id,
          outcome: "success",
          detail: { task_id: run.task_id, run_id: run.id, kind: input.kind, size: input.size },
          requestId: input.requestId,
        });
        return tx.get<TaskArtifactRow>("SELECT * FROM task_artifacts WHERE org_id = ? AND id = ?", [input.orgId, id]);
      },
      { userId: undefined },
    );
  } catch (error) {
    const concurrent = await findTaskArtifactByIdempotency(ctx, input.orgId, input.runId, input.idempotencyKey);
    if (concurrent) {
      if (concurrent.idempotency_hash !== input.idempotencyHash) {
        throw new TaskIdempotencyConflictError("idempotency key reused with a different artifact payload");
      }
      return { artifact: concurrent, replayed: true };
    }
    throw error;
  }
  if (!artifact) throw new Error("task artifact insert failed");
  return { artifact, replayed: false };
}

async function appendTaskEvent(
  tx: DatabasePort,
  input: {
    orgId: string;
    taskId: string;
    runId: string | null;
    state: TaskState;
    reason: string | null;
    actorType: "user" | "service" | "system";
    actorId: string | null;
    metadata: Record<string, unknown>;
    idempotencyKey: string | null;
    now: number;
  },
): Promise<void> {
  await tx.run(
    `INSERT INTO task_events
      (id, org_id, task_id, run_id, state, reason, actor_type, actor_id, metadata, idempotency_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      randomId(),
      input.orgId,
      input.taskId,
      input.runId,
      input.state,
      input.reason,
      input.actorType,
      input.actorId,
      JSON.stringify(input.metadata),
      input.idempotencyKey,
      input.now,
    ],
  );
}
