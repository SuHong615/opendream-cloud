// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import {
  devLogin,
  headers,
  setupHarness,
  type AuthSession,
  type TestHarness,
} from "./helpers/app";

let harness: TestHarness;
let app: FastifyInstance;

const SHARED_PROFILE = "00000000-0000-0000-0000-000000000101";
const INTERNAL_TOKEN = "task-internal-service-token-0123456789";

beforeAll(async () => {
  harness = await setupHarness({
    DEPLOYMENT_RUNNER: "mock",
    INTERNAL_SERVICE_TOKEN: INTERNAL_TOKEN,
  });
  app = harness.app;
});

afterAll(async () => {
  await harness.close();
});

type Role = "org_admin" | "team_admin" | "builder" | "operator" | "viewer" | "auditor";
type TeamRole = "team_admin" | "member" | "viewer";
type ErrorBody = { error: { code: string; reason?: string; details?: Record<string, unknown> } };
type TaskBody = {
  id: string;
  org_id: string;
  team_id: string;
  app_id: string;
  deployment_id: string;
  release_id: string;
  created_by: string;
  state: string;
  input?: unknown;
};

const email = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;

async function inviteRole(admin: AuthSession, role: Exclude<Role, "org_admin">): Promise<AuthSession> {
  const address = email(`p1-task-${role}`);
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/organizations/current/members",
    headers: headers(admin),
    payload: { email: address, role },
  });
  expect(response.statusCode).toBe(201);
  return devLogin(app, address);
}

async function createTeam(admin: AuthSession, name: string): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/teams",
    headers: headers(admin),
    payload: { name },
  });
  expect(response.statusCode).toBe(201);
  return (response.json() as { id: string }).id;
}

async function addTeamMember(
  admin: AuthSession,
  teamId: string,
  session: AuthSession,
  role: TeamRole,
): Promise<void> {
  const response = await app.inject({
    method: "POST",
    url: `/api/v1/teams/${teamId}/members`,
    headers: headers(admin),
    payload: { email: session.email, role },
  });
  expect(response.statusCode).toBe(201);
}

function defaultTeamId(orgId: string): string {
  const row = harness.ctx.sqlite
    .query<{ id: string }, [string]>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE LIMIT 1")
    .get(orgId);
  if (!row) throw new Error("default team not found");
  return row.id;
}

async function createApp(session: AuthSession, teamId: string): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/apps",
    headers: headers(session),
    payload: {
      team_id: teamId,
      name: `P1 Task App ${crypto.randomUUID().slice(0, 8)}`,
      visibility: "team",
    },
  });
  expect(response.statusCode).toBe(201);
  return (response.json() as { id: string }).id;
}

async function createRelease(session: AuthSession, appId: string, label: string): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: `/api/v1/apps/${appId}/releases`,
    headers: { ...headers(session), "idempotency-key": crypto.randomUUID() },
    payload: { manifest: { image: label, run: "bun index.ts" } },
  });
  expect(response.statusCode).toBe(201);
  const release = response.json() as { id: string };
  const published = await app.inject({
    method: "POST",
    url: `/api/v1/apps/${appId}/releases/${release.id}/publish`,
    headers: headers(session),
    payload: {},
  });
  expect(published.statusCode).toBe(200);
  return release.id;
}

async function deploy(session: AuthSession, appId: string, releaseId: string) {
  const response = await app.inject({
    method: "POST",
    url: `/api/v1/apps/${appId}/deployments`,
    headers: { ...headers(session), "idempotency-key": crypto.randomUUID() },
    payload: { release_id: releaseId, runtime_profile_id: SHARED_PROFILE },
  });
  expect(response.statusCode).toBe(201);
  return response.json() as { id: string; status: string; release_id: string };
}

function setQuotas(orgId: string, teamId: string, tasks = 20): void {
  const now = Date.now();
  harness.ctx.sqlite
    .query(
      `INSERT INTO org_quotas
         (org_id, workspaces, members, budget_usd, mcp_servers, apps, deployments, tasks, updated_at)
       VALUES (?, 10, 50, 100, 20, 20, 20, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET tasks = excluded.tasks, updated_at = excluded.updated_at`,
    )
    .run(orgId, tasks, now);
  harness.ctx.sqlite
    .query(
      `INSERT INTO team_quotas
         (team_id, org_id, workspaces, members, budget_usd, mcp_servers, apps, deployments, tasks, updated_at)
       VALUES (?, ?, 10, 50, 100, 20, 20, 20, ?, ?)
       ON CONFLICT(team_id) DO UPDATE SET tasks = excluded.tasks, updated_at = excluded.updated_at`,
    )
    .run(teamId, orgId, tasks, now);
}

function insertApprovedEntitlement(
  orgId: string,
  userId: string,
  teamId: string,
  appId: string,
): string {
  const id = crypto.randomUUID();
  const now = Date.now();
  harness.ctx.sqlite
    .query(
      `INSERT INTO app_entitlements
         (id, org_id, user_id, team_id, app_id, state, requested_at, decided_at, decided_by,
          expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'approved', ?, ?, ?, NULL, ?, ?)`,
    )
    .run(id, orgId, userId, teamId, appId, now, now, userId, now, now);
  return id;
}

async function createTask(
  session: AuthSession,
  payload: { app_id?: string; deployment_id?: string; team_id?: string; input?: unknown },
) {
  return app.inject({
    method: "POST",
    url: "/api/v1/tasks",
    headers: headers(session),
    payload,
  });
}

function internalHeaders(key?: string): Record<string, string> {
  return {
    authorization: `Bearer ${INTERNAL_TOKEN}`,
    ...(key ? { "idempotency-key": key } : {}),
  };
}

function countAudit(action: string, resourceId: string): number {
  const row = harness.ctx.sqlite
    .query<{ c: number }, [string, string]>(
      "SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND resource_id = ?",
    )
    .get(action, resourceId);
  return Number(row?.c ?? 0);
}

describe("P1 Task / Run / Artifact work chain", () => {
  test("D3 task creation gate checks permission, entitlement, deployment, membership and quota before binding release", async () => {
    const admin = await devLogin(app, email("p1-d3-admin"));
    const teamA = await createTeam(admin, `D3 Team A ${crypto.randomUUID().slice(0, 6)}`);
    const teamB = await createTeam(admin, `D3 Team B ${crypto.randomUUID().slice(0, 6)}`);
    setQuotas(admin.orgId, teamA);
    setQuotas(admin.orgId, teamB);

    const builder = await inviteRole(admin, "builder");
    const outsider = await inviteRole(admin, "builder");
    const auditor = await inviteRole(admin, "auditor");
    await addTeamMember(admin, teamA, builder, "member");
    await addTeamMember(admin, teamB, outsider, "member");

    const permissionBeforeLookup = await createTask(auditor, {
      app_id: crypto.randomUUID(),
      team_id: teamA,
      input: { prompt: "must not probe" },
    });
    expect(permissionBeforeLookup.statusCode).toBe(403);
    const permissionError = (permissionBeforeLookup.json() as ErrorBody).error;
    expect(permissionError.code).toBe("forbidden");
    expect(permissionError.details?.permission).toBe("app.use");

    const appId = await createApp(admin, teamA);
    const releaseId = await createRelease(admin, appId, "d3-release");
    const running = await deploy(admin, appId, releaseId);

    const noEntitlement = await createTask(builder, { app_id: appId, team_id: teamA, input: { prompt: "denied" } });
    expect(noEntitlement.statusCode).toBe(403);
    expect((noEntitlement.json() as ErrorBody).error.reason).toBe("app_entitlement_required");

    insertApprovedEntitlement(admin.orgId, builder.userId, teamA, appId);
    const normal = await createTask(builder, { app_id: appId, team_id: teamA, input: { prompt: "hello" } });
    expect(normal.statusCode).toBe(201);
    const task = normal.json() as TaskBody;
    expect(task.team_id).toBe(teamA);
    expect(task.release_id).toBe(running.release_id);
    expect(task.deployment_id).toBe(running.id);
    expect(task.created_by).toBe(builder.userId);
    expect(task.input).toEqual({ prompt: "hello" });

    const crossTeam = await createTask(outsider, { app_id: appId, team_id: teamA, input: {} });
    expect(crossTeam.statusCode).toBe(403);
    expect((crossTeam.json() as ErrorBody).error.code).toBe("forbidden");
    const denied = harness.ctx.sqlite
      .query<{ c: number }, [string]>(
        "SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'authz.denied' AND resource_id = ?",
      )
      .get(teamA);
    expect(Number(denied?.c ?? 0)).toBeGreaterThan(0);

    setQuotas(admin.orgId, teamA, 1);
    const quotaDenied = await createTask(builder, { app_id: appId, team_id: teamA, input: { prompt: "quota" } });
    expect(quotaDenied.statusCode).toBe(409);
    expect((quotaDenied.json() as ErrorBody).error.reason).toBe("task_quota_exceeded");
    setQuotas(admin.orgId, teamA);

    const row = harness.ctx.sqlite
      .query<{ team_id: string; release_id: string; state: string }, [string]>(
        "SELECT team_id, release_id, state FROM tasks WHERE id = ?",
      )
      .get(task.id)!;
    expect(row).toEqual({ team_id: teamA, release_id: releaseId, state: "queued" });
  });

  test("E7/C4 stopped deployments reject new tasks while rollback retains historical task, run and artifact lineage", async () => {
    const admin = await devLogin(app, email("p1-e7-admin"));
    const teamId = defaultTeamId(admin.orgId);
    setQuotas(admin.orgId, teamId);
    const appId = await createApp(admin, teamId);
    insertApprovedEntitlement(admin.orgId, admin.userId, teamId, appId);
    const releaseV1 = await createRelease(admin, appId, "c4-v1");
    const releaseV2 = await createRelease(admin, appId, "c4-v2");
    const deploymentV2 = await deploy(admin, appId, releaseV2);

    const original = await createTask(admin, { deployment_id: deploymentV2.id, team_id: teamId, input: { source: "v2" } });
    expect(original.statusCode).toBe(201);
    const originalTask = original.json() as TaskBody;
    expect(originalTask.release_id).toBe(releaseV2);

    const createRun = await app.inject({
      method: "POST",
      url: `/internal/tasks/${originalTask.id}/runs`,
      headers: internalHeaders(`run-${crypto.randomUUID()}`),
      payload: { worker: "mock" },
    });
    expect(createRun.statusCode).toBe(201);
    const run = createRun.json() as { id: string; release_id: string; state: string };
    expect(run.release_id).toBe(releaseV2);

    const runStatus = await app.inject({
      method: "POST",
      url: `/internal/runs/${run.id}/status`,
      headers: internalHeaders(`status-${crypto.randomUUID()}`),
      payload: { state: "succeeded", usage: { tokens: 42 } },
    });
    expect(runStatus.statusCode).toBe(200);
    expect((runStatus.json() as { task_state: string }).task_state).toBe("succeeded");

    const artifactResponse = await app.inject({
      method: "POST",
      url: `/internal/runs/${run.id}/artifacts`,
      headers: internalHeaders(`artifact-${crypto.randomUUID()}`),
      payload: {
        kind: "report",
        storage_ref: "s3://tenant-a/c4/report.json",
        sha256: "a".repeat(64),
        size: 123,
      },
    });
    expect(artifactResponse.statusCode).toBe(201);
    const artifact = artifactResponse.json() as { id: string; task_id: string; storage_ref: string };
    expect(artifact.task_id).toBe(originalTask.id);

    const rollback = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${deploymentV2.id}/rollback`,
      headers: { ...headers(admin), "idempotency-key": crypto.randomUUID() },
      payload: { release_id: releaseV1, confirm: true, confirm_deployment_id: deploymentV2.id },
    });
    expect(rollback.statusCode).toBe(201);
    const restored = rollback.json() as { id: string; status: string; release_id: string };
    expect(restored.status).toBe("running");
    expect(restored.release_id).toBe(releaseV1);

    const historical = await app.inject({
      method: "GET",
      url: `/api/v1/tasks/${originalTask.id}`,
      headers: headers(admin),
    });
    expect(historical.statusCode).toBe(200);
    const historicalBody = historical.json() as TaskBody & {
      runs: Array<{ id: string; release_id: string }>;
      artifacts: Array<{ id: string; release_id?: string }>;
    };
    expect(historicalBody.release_id).toBe(releaseV2);
    expect(historicalBody.runs.find((item) => item.id === run.id)?.release_id).toBe(releaseV2);
    expect(historicalBody.artifacts.find((item) => item.id === artifact.id)).toBeDefined();

    const newTask = await createTask(admin, { deployment_id: restored.id, team_id: teamId, input: { source: "v1" } });
    expect(newTask.statusCode).toBe(201);
    expect((newTask.json() as TaskBody).release_id).toBe(releaseV1);

    const stopped = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${restored.id}/stop`,
      headers: headers(admin),
      payload: { confirm: true, confirm_deployment_id: restored.id },
    });
    expect(stopped.statusCode).toBe(200);
    const blocked = await createTask(admin, { deployment_id: restored.id, team_id: teamId, input: { source: "blocked" } });
    expect(blocked.statusCode).toBe(409);
    expect((blocked.json() as ErrorBody).error.reason).toBe("deployment_not_running");

    const oldStillReadable = await app.inject({
      method: "GET",
      url: `/api/v1/tasks/${originalTask.id}`,
      headers: headers(admin),
    });
    expect(oldStillReadable.statusCode).toBe(200);
    const list = await app.inject({ method: "GET", url: "/api/v1/tasks?limit=100", headers: headers(admin) });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { items: TaskBody[] }).items.map((item) => item.id)).toEqual(
      expect.arrayContaining([originalTask.id, (newTask.json() as TaskBody).id]),
    );

    const replacement = await deploy(admin, appId, releaseV2);
    const recovered = await createTask(admin, { deployment_id: replacement.id, team_id: teamId, input: { source: "recovered" } });
    expect(recovered.statusCode).toBe(201);
    expect((recovered.json() as TaskBody).release_id).toBe(releaseV2);

    expect(countAudit("work.task.created", originalTask.id)).toBe(1);
    expect(countAudit("work.run.succeeded", run.id)).toBe(1);
    expect(countAudit("work.artifact.created", artifact.id)).toBe(1);
  });

  test("internal callbacks are authenticated and idempotent; cancel cascades and auditor receives metadata only", async () => {
    const admin = await devLogin(app, email("p1-internal-admin"));
    const teamId = defaultTeamId(admin.orgId);
    setQuotas(admin.orgId, teamId);
    const appId = await createApp(admin, teamId);
    insertApprovedEntitlement(admin.orgId, admin.userId, teamId, appId);
    const releaseId = await createRelease(admin, appId, "internal-release");
    const deployment = await deploy(admin, appId, releaseId);
    const created = await createTask(admin, {
      app_id: appId,
      team_id: teamId,
      input: { prompt: "private task input" },
    });
    expect(created.statusCode).toBe(201);
    const task = created.json() as TaskBody;

    const unauthorized = await app.inject({
      method: "POST",
      url: `/internal/tasks/${task.id}/runs`,
      headers: { "idempotency-key": "missing-auth-key" },
      payload: {},
    });
    expect(unauthorized.statusCode).toBe(401);

    const authenticated = await app.inject({
      method: "POST",
      url: `/internal/tasks/${task.id}/runs`,
      headers: internalHeaders(`run-${crypto.randomUUID()}`),
      payload: { worker: "mock" },
    });
    expect(authenticated.statusCode).toBe(201);
    const run = authenticated.json() as { id: string; release_id: string; state: string };
    expect(run.state).toBe("queued");

    const missingKey = await app.inject({
      method: "POST",
      url: `/internal/tasks/${task.id}/runs`,
      headers: { authorization: `Bearer ${INTERNAL_TOKEN}` },
      payload: {},
    });
    expect(missingKey.statusCode).toBe(400);
    expect((missingKey.json() as ErrorBody).error.code).toBe("validation_failed");

    const runningKey = `running-${crypto.randomUUID()}`;
    const running = await app.inject({
      method: "POST",
      url: `/internal/runs/${run.id}/status`,
      headers: internalHeaders(runningKey),
      payload: { state: "running", usage: { cpu_ms: 20 } },
    });
    expect(running.statusCode).toBe(200);
    expect((running.json() as { task_state: string }).task_state).toBe("running");

    const runningReplay = await app.inject({
      method: "POST",
      url: `/internal/runs/${run.id}/status`,
      headers: internalHeaders(runningKey),
      payload: { state: "running", usage: { cpu_ms: 20 } },
    });
    expect(runningReplay.statusCode).toBe(200);
    expect(runningReplay.headers["idempotency-replayed"]).toBe("true");
    expect((runningReplay.json() as { replayed: boolean }).replayed).toBe(true);

    const statusConflict = await app.inject({
      method: "POST",
      url: `/internal/runs/${run.id}/status`,
      headers: internalHeaders(runningKey),
      payload: { state: "running", usage: { cpu_ms: 21 } },
    });
    expect(statusConflict.statusCode).toBe(409);
    expect((statusConflict.json() as ErrorBody).error.code).toBe("idempotency_conflict");

    const artifactKey = `artifact-${crypto.randomUUID()}`;
    const artifactPayload = {
      kind: "transcript",
      storage_ref: "s3://tenant/private/transcript.txt",
      sha256: "b".repeat(64),
      size: 9,
    };
    const artifact = await app.inject({
      method: "POST",
      url: `/internal/runs/${run.id}/artifacts`,
      headers: internalHeaders(artifactKey),
      payload: artifactPayload,
    });
    expect(artifact.statusCode).toBe(201);
    const artifactBody = artifact.json() as { id: string };
    const artifactReplay = await app.inject({
      method: "POST",
      url: `/internal/runs/${run.id}/artifacts`,
      headers: internalHeaders(artifactKey),
      payload: artifactPayload,
    });
    expect(artifactReplay.statusCode).toBe(200);
    expect(artifactReplay.headers["idempotency-replayed"]).toBe("true");
    const artifactConflict = await app.inject({
      method: "POST",
      url: `/internal/runs/${run.id}/artifacts`,
      headers: internalHeaders(artifactKey),
      payload: { ...artifactPayload, storage_ref: "s3://tenant/different.txt" },
    });
    expect(artifactConflict.statusCode).toBe(409);
    expect((artifactConflict.json() as ErrorBody).error.code).toBe("idempotency_conflict");

    const cancelled = await app.inject({
      method: "POST",
      url: `/api/v1/tasks/${task.id}/cancel`,
      headers: headers(admin),
      payload: {},
    });
    expect(cancelled.statusCode).toBe(200);
    const cancelledBody = cancelled.json() as TaskBody & { cancelled: boolean; runs: Array<{ id: string; state: string }> };
    expect(cancelledBody.state).toBe("cancelled");
    expect(cancelledBody.cancelled).toBe(true);
    expect(cancelledBody.runs.find((item) => item.id === run.id)?.state).toBe("cancelled");
    const cancelledAgain = await app.inject({
      method: "POST",
      url: `/api/v1/tasks/${task.id}/cancel`,
      headers: headers(admin),
      payload: {},
    });
    expect(cancelledAgain.statusCode).toBe(200);
    expect((cancelledAgain.json() as { cancelled: boolean }).cancelled).toBe(false);

    const terminalCallback = await app.inject({
      method: "POST",
      url: `/internal/runs/${run.id}/status`,
      headers: internalHeaders(`terminal-${crypto.randomUUID()}`),
      payload: { state: "succeeded", usage: { cpu_ms: 23 } },
    });
    expect(terminalCallback.statusCode).toBe(200);
    expect((terminalCallback.json() as { task_state: string }).task_state).toBe("cancelled");

    const auditor = await inviteRole(admin, "auditor");
    const auditorRead = await app.inject({
      method: "GET",
      url: `/api/v1/tasks/${task.id}`,
      headers: headers(auditor),
    });
    expect(auditorRead.statusCode).toBe(200);
    const auditorBody = auditorRead.json() as TaskBody & {
      artifacts: Array<{ id: string; storage_ref?: string }>;
    };
    expect("input" in auditorBody).toBe(false);
    const hiddenArtifact = auditorBody.artifacts.find((item) => item.id === artifactBody.id);
    expect(hiddenArtifact).toBeDefined();
    expect("storage_ref" in hiddenArtifact!).toBe(false);

    const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: auditor.cookie } });
    expect(me.statusCode).toBe(200);
    const permissions = (me.json() as { permissions: string[] }).permissions;
    expect(permissions).toEqual(expect.arrayContaining(["work.task.read", "work.artifact.read"]));

    const otherAdmin = await devLogin(app, email("p1-cross-tenant-admin"));
    const crossTenant = await app.inject({
      method: "GET",
      url: `/api/v1/tasks/${task.id}`,
      headers: headers(otherAdmin),
    });
    expect(crossTenant.statusCode).toBe(404);

    const dbTask = harness.ctx.sqlite
      .query<{ state: string; release_id: string }, [string]>("SELECT state, release_id FROM tasks WHERE id = ?")
      .get(task.id)!;
    const dbRun = harness.ctx.sqlite
      .query<{ state: string; release_id: string }, [string]>("SELECT state, release_id FROM task_runs WHERE id = ?")
      .get(run.id)!;
    const dbArtifact = harness.ctx.sqlite
      .query<{ task_id: string; run_id: string }, [string]>("SELECT task_id, run_id FROM task_artifacts WHERE id = ?")
      .get(artifactBody.id)!;
    const eventCount = harness.ctx.sqlite
      .query<{ c: number }, [string]>("SELECT COUNT(*) AS c FROM task_events WHERE task_id = ?")
      .get(task.id)!;
    expect(dbTask).toEqual({ state: "cancelled", release_id: releaseId });
    expect(dbRun).toEqual({ state: "succeeded", release_id: releaseId });
    expect(dbArtifact).toEqual({ task_id: task.id, run_id: run.id });
    expect(() =>
      harness.ctx.sqlite
        .query("UPDATE tasks SET release_id = ? WHERE id = ?")
        .run(crypto.randomUUID(), task.id),
    ).toThrow("task binding is immutable");
    expect(Number(eventCount.c)).toBeGreaterThanOrEqual(6);

    expect(() =>
      harness.ctx.sqlite.query("UPDATE task_events SET reason = 'tampered' WHERE task_id = ?").run(task.id),
    ).toThrow("append-only");
    expect(() =>
      harness.ctx.sqlite.query("DELETE FROM task_events WHERE task_id = ?").run(task.id),
    ).toThrow("append-only");

    expect(countAudit("work.task.created", task.id)).toBe(1);
    expect(countAudit("work.task.cancelled", task.id)).toBe(1);
    expect(countAudit("work.run.running", run.id)).toBe(1);
    expect(countAudit("work.run.cancelled", run.id)).toBe(1);
    expect(countAudit("work.run.succeeded", run.id)).toBe(1);
  });
});