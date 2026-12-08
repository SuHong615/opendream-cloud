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
import {
  K8sDeploymentRunner,
  MockDeploymentRunner,
  selectDeploymentRunner,
} from "../src/deployment/runner";
import { signTicket } from "../src/lib/crypto";
import { loadEnv } from "../src/env";
import { verifyDeploymentTicket } from "../src/services/tickets";

let harness: TestHarness;
let app: FastifyInstance;

const SHARED_PROFILE = "00000000-0000-0000-0000-000000000101";
const DEDICATED_PROFILE = "00000000-0000-0000-0000-000000000102";

beforeAll(async () => {
  harness = await setupHarness({ DEPLOYMENT_RUNNER: "mock" });
  app = harness.app;
});

afterAll(async () => {
  await harness.close();
});

const email = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;
type Role = "org_admin" | "team_admin" | "builder" | "operator" | "viewer" | "auditor";
type TeamRole = "team_admin" | "member" | "viewer";
type ErrorBody = { error: { code: string; reason?: string; details?: Record<string, unknown> } };

async function inviteRole(admin: AuthSession, role: Exclude<Role, "org_admin">): Promise<AuthSession> {
  const address = email(`m4b2a-${role}`);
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

async function createApp(
  session: AuthSession,
  teamId: string,
  input: { name?: string; visibility?: "private" | "team" | "org" } = {},
): Promise<{ id: string; team_id: string; status: string; visibility: string; name: string; slug: string }> {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/apps",
    headers: headers(session),
    payload: {
      team_id: teamId,
      name: input.name ?? `App ${crypto.randomUUID().slice(0, 8)}`,
      visibility: input.visibility ?? "team",
    },
  });
  expect(response.statusCode).toBe(201);
  return response.json() as { id: string; team_id: string; status: string; visibility: string; name: string; slug: string };
}

async function advanceAppTo(session: AuthSession, appId: string, target: "released" | "live"): Promise<void> {
  const sequence = target === "released" ? ["building", "testing", "released"] : ["building", "testing", "released", "live"];
  for (const status of sequence) {
    const response = await app.inject({
      method: "PATCH",
      url: `/api/v1/apps/${appId}`,
      headers: headers(session),
      payload: { status },
    });
    expect(response.statusCode).toBe(200);
  }
}

async function createRelease(
  session: AuthSession,
  appId: string,
  options: { key?: string; label?: string; publish?: boolean } = {},
): Promise<{ id: string; version: number; status: string; manifest: Record<string, unknown>; idempotency_key?: string }> {
  const key = options.key ?? crypto.randomUUID();
  const response = await app.inject({
    method: "POST",
    url: `/api/v1/apps/${appId}/releases`,
    headers: { ...headers(session), "idempotency-key": key },
    payload: { manifest: { image: options.label ?? crypto.randomUUID(), run: "bun index.ts" } },
  });
  expect(response.statusCode).toBe(201);
  const release = response.json() as { id: string; version: number; status: string; manifest: Record<string, unknown> };
  if (options.publish !== false) {
    const published = await app.inject({
      method: "POST",
      url: `/api/v1/apps/${appId}/releases/${release.id}/publish`,
      headers: headers(session),
      payload: {},
    });
    expect(published.statusCode).toBe(200);
    return published.json() as { id: string; version: number; status: string; manifest: Record<string, unknown> };
  }
  return release;
}

async function deploy(
  session: AuthSession,
  appId: string,
  releaseId: string,
  profileId: string,
  key = crypto.randomUUID(),
  mode?: "shared" | "dedicated",
) {
  return app.inject({
    method: "POST",
    url: `/api/v1/apps/${appId}/deployments`,
    headers: { ...headers(session), "idempotency-key": key },
    payload: { release_id: releaseId, runtime_profile_id: profileId, ...(mode ? { mode } : {}) },
  });
}

function deploymentConfirmation(id: string): { confirm: true; confirm_deployment_id: string } {
  return { confirm: true, confirm_deployment_id: id };
}

function setQuotas(
  orgId: string,
  teamId: string,
  input: { apps?: number; deployments?: number; teamDeployments?: number; orgDeployments?: number } = {},
): void {
  const now = Date.now();
  harness.ctx.sqlite
    .query(
      `INSERT INTO org_quotas (org_id, workspaces, members, budget_usd, mcp_servers, apps, deployments, updated_at)
       VALUES (?, 10, 50, 100, 20, ?, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET apps = excluded.apps, deployments = excluded.deployments,
         updated_at = excluded.updated_at`,
    )
    .run(orgId, input.apps ?? 20, input.orgDeployments ?? input.deployments ?? 20, now);
  harness.ctx.sqlite
    .query(
      `INSERT INTO team_quotas (team_id, org_id, workspaces, members, budget_usd, mcp_servers, apps, deployments, updated_at)
       VALUES (?, ?, 10, 50, 100, 20, ?, ?, ?)
       ON CONFLICT(team_id) DO UPDATE SET apps = excluded.apps, deployments = excluded.deployments,
         updated_at = excluded.updated_at`,
    )
    .run(teamId, orgId, input.apps ?? 20, input.teamDeployments ?? input.deployments ?? 20, now);
}

function insertApprovedEntitlement(
  orgId: string,
  userId: string,
  teamId: string,
  appId: string,
  input: { expiresAt?: number | null } = {},
): string {
  const id = crypto.randomUUID();
  const now = Date.now();
  harness.ctx.sqlite
    .query(
      `INSERT INTO app_entitlements
         (id, org_id, user_id, team_id, app_id, state, requested_at, decided_at, decided_by,
          expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, orgId, userId, teamId, appId, now, now, userId, input.expiresAt ?? null, now, now);
  return id;
}

function deniedAuditCount(resourceId: string): number {
  const row = harness.ctx.sqlite
    .query<{ c: number }, [string]>(
      "SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'authz.denied' AND resource_id = ?",
    )
    .get(resourceId);
  return Number(row?.c ?? 0);
}

function countRows(table: string, where: string, params: string[]): number {
  const row = harness.ctx.sqlite
    .query<{ c: number }, string[]>(`SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`)
    .get(...params);
  return Number(row?.c ?? 0);
}

describe("P0-M4b2a application and release control plane", () => {
  test("M4B2A-APP lifecycle is linear, current status is idempotent and skips are rejected", async () => {
    const admin = await devLogin(app, email("m4b2a-app-admin"));
    const teamId = defaultTeamId(admin.orgId);
    setQuotas(admin.orgId, teamId);
    const created = await createApp(admin, teamId, { name: "Lifecycle App" });
    expect(created.status).toBe("draft");

    const building = await app.inject({
      method: "PATCH",
      url: `/api/v1/apps/${created.id}`,
      headers: headers(admin),
      payload: { status: "building" },
    });
    expect(building.statusCode).toBe(200);
    expect((building.json() as { status: string }).status).toBe("building");

    const idempotent = await app.inject({
      method: "PATCH",
      url: `/api/v1/apps/${created.id}`,
      headers: headers(admin),
      payload: { status: "building" },
    });
    expect(idempotent.statusCode).toBe(200);
    expect((idempotent.json() as { status: string }).status).toBe("building");

    const skipped = await app.inject({
      method: "PATCH",
      url: `/api/v1/apps/${created.id}`,
      headers: headers(admin),
      payload: { status: "released" },
    });
    expect(skipped.statusCode).toBe(409);
    expect((skipped.json() as ErrorBody).error.code).toBe("conflict");

    await advanceAppTo(admin, created.id, "live");
    const detail = await app.inject({ method: "GET", url: `/api/v1/apps/${created.id}`, headers: { cookie: admin.cookie } });
    expect(detail.statusCode).toBe(200);
    expect((detail.json() as { status: string }).status).toBe("live");
  });

  test("M4B2A-QUOTA-FALLBACK legacy org and team without quota rows use schema defaults", async () => {
    const admin = await devLogin(app, email("m4b2a-default-quota"));
    const teamId = defaultTeamId(admin.orgId);
    expect(countRows("org_quotas", "org_id = ?", [admin.orgId])).toBe(0);
    expect(countRows("team_quotas", "team_id = ?", [teamId])).toBe(0);

    const application = await createApp(admin, teamId);
    const release = await createRelease(admin, application.id);
    const deployed = await deploy(admin, application.id, release.id, SHARED_PROFILE);
    expect(deployed.statusCode).toBe(201);
  });
  test("M4B2A-RELEASE versions are append-only, create/publish replay is stable and published content is immutable", async () => {
    const admin = await devLogin(app, email("m4b2a-release-admin"));
    const teamId = defaultTeamId(admin.orgId);
    setQuotas(admin.orgId, teamId);
    const application = await createApp(admin, teamId);
    const key = crypto.randomUUID();
    const payload = { manifest: { image: "registry.example/app:v1", command: ["bun", "run", "start"] } };

    const first = await app.inject({
      method: "POST",
      url: `/api/v1/apps/${application.id}/releases`,
      headers: { ...headers(admin), "idempotency-key": key },
      payload,
    });
    expect(first.statusCode).toBe(201);
    const release = first.json() as { id: string; team_id: string; version: number; status: string; manifest: Record<string, unknown> };
    expect(release.team_id).toBe(teamId);
    expect(release.version).toBe(1);
    expect(release.status).toBe("draft");
    expect(release.manifest.image).toBe("registry.example/app:v1");

    const replay = await app.inject({
      method: "POST",
      url: `/api/v1/apps/${application.id}/releases`,
      headers: { ...headers(admin), "idempotency-key": key },
      payload,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.headers["idempotency-replayed"]).toBe("true");
    expect((replay.json() as { id: string }).id).toBe(release.id);

    const conflict = await app.inject({
      method: "POST",
      url: `/api/v1/apps/${application.id}/releases`,
      headers: { ...headers(admin), "idempotency-key": key },
      payload: { manifest: { image: "registry.example/app:v1-changed" } },
    });
    expect(conflict.statusCode).toBe(409);
    expect((conflict.json() as ErrorBody).error.code).toBe("idempotency_conflict");

    const second = await createRelease(admin, application.id, { publish: false });
    expect(second.version).toBe(2);

    const published = await app.inject({
      method: "POST",
      url: `/api/v1/apps/${application.id}/releases/${release.id}/publish`,
      headers: { ...headers(admin), "x-request-id": "m4b2a-release-publish" },
      payload: {},
    });
    expect(published.statusCode).toBe(200);
    const publishedBody = published.json() as { status: string; request_id: string; audit_id: string };
    expect(publishedBody.status).toBe("published");
    expect(publishedBody.request_id).toBe("m4b2a-release-publish");
    const publishAudit = harness.ctx.sqlite
      .query<{ id: string; request_id: string }, [string, string]>(
        "SELECT id, request_id FROM audit_logs WHERE action = ? AND resource_id = ?",
      )
      .get("app.release.published", release.id);
    expect(publishAudit?.id).toBe(publishedBody.audit_id);
    expect(publishAudit?.request_id).toBe(publishedBody.request_id);
    const publishedReplay = await app.inject({
      method: "POST",
      url: `/api/v1/apps/${application.id}/releases/${release.id}/publish`,
      headers: headers(admin),
      payload: {},
    });
    expect(publishedReplay.statusCode).toBe(200);
    expect((publishedReplay.json() as { id: string }).id).toBe(release.id);

    expect(() =>
      harness.ctx.sqlite
        .query("UPDATE releases SET manifest = ? WHERE id = ?")
        .run(JSON.stringify({ tampered: true }), release.id),
    ).toThrow();
    const unchanged = harness.ctx.sqlite
      .query<{ manifest: string }, [string]>("SELECT manifest FROM releases WHERE id = ?")
      .get(release.id)!;
    expect(JSON.parse(unchanged.manifest).image).toBe("registry.example/app:v1");

    const deprecated = await app.inject({
      method: "POST",
      url: `/api/v1/apps/${application.id}/releases/${release.id}/deprecate`,
      headers: headers(admin),
      payload: {},
    });
    expect(deprecated.statusCode).toBe(200);
    expect((deprecated.json() as { status: string }).status).toBe("deprecated");
    const deprecatedReplay = await app.inject({
      method: "POST",
      url: `/api/v1/apps/${application.id}/releases/${release.id}/deprecate`,
      headers: headers(admin),
      payload: {},
    });
    expect(deprecatedReplay.statusCode).toBe(200);
    expect((deprecatedReplay.json() as { status: string }).status).toBe("deprecated");

    const deprecatedDeployment = await deploy(admin, application.id, release.id, SHARED_PROFILE);
    expect(deprecatedDeployment.statusCode).toBe(412);
    expect((deprecatedDeployment.json() as ErrorBody).error.reason).toBe("release_not_published");

    const outbox = harness.ctx.sqlite
      .query<{ topic: string }, [string, string]>("SELECT topic FROM outbox_events WHERE topic = ? AND payload LIKE ?")
      .all("app.release.published", `%${release.id}%`);
    expect(outbox.length).toBe(1);
  });

  test("M4B2A-VISIBILITY builders see their team, viewers require released/live plus grant, auditors see org metadata", async () => {
    const admin = await devLogin(app, email("m4b2a-vis-admin"));
    const builder = await inviteRole(admin, "builder");
    const viewer = await inviteRole(admin, "viewer");
    const auditor = await inviteRole(admin, "auditor");
    const teamA = await createTeam(admin, "Visibility A");
    const teamB = await createTeam(admin, "Visibility B");
    setQuotas(admin.orgId, teamA);
    setQuotas(admin.orgId, teamB);
    await addTeamMember(admin, teamA, builder, "member");
    await addTeamMember(admin, teamA, viewer, "viewer");

    const appA = await createApp(admin, teamA, { name: "Visible A", visibility: "team" });
    const draftA = await createApp(admin, teamA, { name: "Draft A", visibility: "team" });
    const appB = await createApp(admin, teamB, { name: "Visible B", visibility: "team" });
    await advanceAppTo(admin, appA.id, "live");
    await createRelease(admin, appA.id);
    await advanceAppTo(admin, appB.id, "released");

    const builderList = await app.inject({ method: "GET", url: "/api/v1/apps?scope=studio", headers: { cookie: builder.cookie } });
    expect(builderList.statusCode).toBe(200);
    const builderIds = (builderList.json() as { items: Array<{ id: string }> }).items.map((item) => item.id);
    expect(builderIds).toContain(appA.id);
    expect(builderIds).toContain(draftA.id);
    expect(builderIds).not.toContain(appB.id);

    const noGrant = await app.inject({ method: "GET", url: "/api/v1/apps?scope=work", headers: { cookie: viewer.cookie } });
    expect(noGrant.statusCode).toBe(200);
    expect((noGrant.json() as { items: Array<{ id: string }> }).items).toEqual([]);

    insertApprovedEntitlement(admin.orgId, viewer.userId, teamA, appA.id);
    const granted = await app.inject({ method: "GET", url: "/api/v1/apps?scope=work", headers: { cookie: viewer.cookie } });
    expect(granted.statusCode).toBe(200);
    expect((granted.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual([appA.id]);
    const draftDetail = await app.inject({ method: "GET", url: `/api/v1/apps/${draftA.id}`, headers: { cookie: viewer.cookie } });
    expect(draftDetail.statusCode).toBe(403);

    const auditorList = await app.inject({ method: "GET", url: "/api/v1/apps", headers: { cookie: auditor.cookie } });
    expect(auditorList.statusCode).toBe(200);
    const auditorIds = (auditorList.json() as { items: Array<{ id: string }> }).items.map((item) => item.id);
    expect(auditorIds).toEqual(expect.arrayContaining([appA.id, draftA.id, appB.id]));
  });

  test("M4B2A-SCOPE same-tenant cross-team is 403 with audit and cross-tenant is 404", async () => {
    const admin = await devLogin(app, email("m4b2a-scope-admin"));
    const teamAdmin = await inviteRole(admin, "team_admin");
    const teamA = await createTeam(admin, "Scope A");
    const teamB = await createTeam(admin, "Scope B");
    setQuotas(admin.orgId, teamA);
    setQuotas(admin.orgId, teamB);
    await addTeamMember(admin, teamA, teamAdmin, "team_admin");
    const teamBApp = await createApp(admin, teamB);

    const denied = await app.inject({
      method: "GET",
      url: `/api/v1/apps/${teamBApp.id}`,
      headers: { cookie: teamAdmin.cookie },
    });
    expect(denied.statusCode).toBe(403);
    expect((denied.json() as ErrorBody).error.code).toBe("forbidden");
    expect(deniedAuditCount(teamBApp.id)).toBeGreaterThanOrEqual(1);

    const otherAdmin = await devLogin(app, email("m4b2a-other-tenant"));
    const otherTeam = defaultTeamId(otherAdmin.orgId);
    setQuotas(otherAdmin.orgId, otherTeam);
    const otherApp = await createApp(otherAdmin, otherTeam);
    const crossTenant = await app.inject({
      method: "GET",
      url: `/api/v1/apps/${otherApp.id}`,
      headers: { cookie: admin.cookie },
    });
    expect(crossTenant.statusCode).toBe(404);
    expect((crossTenant.json() as ErrorBody).error.code).toBe("not_found");
  });
});

async function createRuntimeProfile(
  session: AuthSession,
  input: {
    name?: string;
    mode?: "shared" | "dedicated";
    status?: "active" | "inactive";
    securityContext?: Record<string, unknown>;
    quota?: Record<string, unknown>;
  } = {},
): Promise<{
  id: string;
  name: string;
  mode: string;
  status: string;
  resource_spec: Record<string, unknown>;
  storage_spec: Record<string, unknown>;
  quota: Record<string, unknown>;
  security_context: Record<string, unknown>;
  platform_managed: boolean;
}> {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/runtime-profiles",
    headers: headers(session),
    payload: {
      name: input.name ?? `Profile ${crypto.randomUUID().slice(0, 8)}`,
      mode: input.mode ?? "shared",
      status: input.status ?? "active",
      resource_spec: { cpu: "500m", memory: "512Mi" },
      image: "registry.example/runtime:test",
      network_policy_template_ref: "network-default",
      storage_spec: { size: "1Gi" },
      quota: input.quota ?? { max_deployments: 2 },
      security_context: input.securityContext ?? { run_as_non_root: true },
    },
  });
  expect(response.statusCode).toBe(201);
  return response.json() as {
    id: string;
    name: string;
    mode: string;
    status: string;
    resource_spec: Record<string, unknown>;
    storage_spec: Record<string, unknown>;
    quota: Record<string, unknown>;
    security_context: Record<string, unknown>;
    platform_managed: boolean;
  };
}

describe("P0-M4b2a deployment and app entitlement control plane", () => {
  test("M4B2A-RUNTIME profiles are tenant scoped, secret-free and platform profiles are read-only", async () => {
    const admin = await devLogin(app, email("m4b2a-runtime-admin"));
    const profiles = await app.inject({
      method: "GET",
      url: "/api/v1/runtime-profiles",
      headers: { cookie: admin.cookie },
    });
    expect(profiles.statusCode).toBe(200);
    const platform = (profiles.json() as { items: Array<{ id: string; platform_managed: boolean }> }).items;
    expect(platform).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: SHARED_PROFILE, platform_managed: true }),
      expect.objectContaining({ id: DEDICATED_PROFILE, platform_managed: true }),
    ]));

    const created = await createRuntimeProfile(admin, { name: `Runtime ${crypto.randomUUID().slice(0, 8)}` });
    expect(created.platform_managed).toBe(false);
    expect(created.resource_spec.cpu).toBe("500m");
    expect(created.storage_spec.size).toBe("1Gi");
    expect(created.quota.max_deployments).toBe(2);
    expect(created.security_context.run_as_non_root).toBe(true);

    const patched = await app.inject({
      method: "PATCH",
      url: `/api/v1/runtime-profiles/${created.id}`,
      headers: headers(admin),
      payload: { status: "inactive", quota: { max_deployments: 4 } },
    });
    expect(patched.statusCode).toBe(200);
    const patchedBody = patched.json() as { status: string; quota: Record<string, unknown> };
    expect(patchedBody.status).toBe("inactive");
    expect(patchedBody.quota.max_deployments).toBe(4);

    const secretRejected = await app.inject({
      method: "POST",
      url: "/api/v1/runtime-profiles",
      headers: headers(admin),
      payload: {
        name: `Secret ${crypto.randomUUID().slice(0, 8)}`,
        mode: "dedicated",
        resource_spec: { cpu: "1" },
        image: "registry.example/runtime:test",
        network_policy_template_ref: "network-default",
        storage_spec: { credential_ref: "plaintext" },
      },
    });
    expect(secretRejected.statusCode).toBe(400);
    expect((secretRejected.json() as ErrorBody).error.code).toBe("validation_failed");

    harness.ctx.sqlite
      .query("UPDATE runtime_profiles SET security_context = ? WHERE id = ?")
      .run(JSON.stringify({ token: "must-not-leak" }), created.id);
    const redacted = await app.inject({
      method: "GET",
      url: "/api/v1/runtime-profiles?q=" + encodeURIComponent(created.name),
      headers: { cookie: admin.cookie },
    });
    expect(redacted.statusCode).toBe(200);
    const redactedItem = (redacted.json() as { items: Array<{ security_context: Record<string, unknown> }> }).items[0]!;
    expect(redactedItem.security_context.token).toBe("[REDACTED]");
    expect(redacted.body).not.toContain("must-not-leak");

    const platformPatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/runtime-profiles/${SHARED_PROFILE}`,
      headers: headers(admin),
      payload: { status: "inactive" },
    });
    expect(platformPatch.statusCode).toBe(403);
    expect((platformPatch.json() as ErrorBody).error.details?.reason).toBe("platform_profile_read_only");
  });

  test("M4B2A-ENTITLEMENT follows pending/approved/rejected/revoked/expired and prevents self approval", async () => {
    const admin = await devLogin(app, email("m4b2a-ent-admin"));
    const approver = await inviteRole(admin, "team_admin");
    const teamId = await createTeam(admin, "Entitlement Team");
    setQuotas(admin.orgId, teamId);
    await addTeamMember(admin, teamId, approver, "team_admin");

    const appOne = await createApp(admin, teamId);
    const request = await app.inject({
      method: "POST",
      url: "/api/v1/app-entitlements",
      headers: headers(admin),
      payload: { app_id: appOne.id, support_reason: "dedicated workload" },
    });
    expect(request.statusCode).toBe(201);
    const pending = request.json() as { id: string; state: string; user_id: string };
    expect(pending.state).toBe("pending");
    expect(pending.user_id).toBe(admin.userId);

    const duplicate = await app.inject({
      method: "POST",
      url: "/api/v1/app-entitlements",
      headers: headers(admin),
      payload: { app_id: appOne.id },
    });
    expect(duplicate.statusCode).toBe(409);
    expect((duplicate.json() as ErrorBody).error.reason).toBe("invalid_state_transition");

    const selfApproval = await app.inject({
      method: "POST",
      url: `/api/v1/app-entitlements/${pending.id}/approve`,
      headers: headers(admin),
      payload: {},
    });
    expect(selfApproval.statusCode).toBe(403);
    expect((selfApproval.json() as ErrorBody).error.details?.reason).toBe("applicant_cannot_decide");

    const approved = await app.inject({
      method: "POST",
      url: `/api/v1/app-entitlements/${pending.id}/approve`,
      headers: headers(approver),
      payload: { reason: "approved for dedicated deployment" },
    });
    expect(approved.statusCode).toBe(200);
    expect((approved.json() as { state: string }).state).toBe("approved");

    const approvedDuplicate = await app.inject({
      method: "POST",
      url: "/api/v1/app-entitlements",
      headers: headers(admin),
      payload: { app_id: appOne.id },
    });
    expect(approvedDuplicate.statusCode).toBe(409);
    expect((approvedDuplicate.json() as ErrorBody).error.reason).toBe("invalid_state_transition");

    const revoked = await app.inject({
      method: "POST",
      url: `/api/v1/app-entitlements/${pending.id}/revoke`,
      headers: headers(approver),
      payload: { reason: "access no longer needed" },
    });
    expect(revoked.statusCode).toBe(200);
    expect((revoked.json() as { state: string }).state).toBe("revoked");

    const appTwo = await createApp(admin, teamId);
    const second = await app.inject({
      method: "POST",
      url: "/api/v1/app-entitlements",
      headers: headers(admin),
      payload: { app_id: appTwo.id },
    });
    expect(second.statusCode).toBe(201);
    const rejected = await app.inject({
      method: "POST",
      url: `/api/v1/app-entitlements/${(second.json() as { id: string }).id}/reject`,
      headers: headers(approver),
      payload: { reason: "not justified" },
    });
    expect(rejected.statusCode).toBe(200);
    expect((rejected.json() as { state: string }).state).toBe("rejected");

    const appThree = await createApp(admin, teamId);
    const expiring = await app.inject({
      method: "POST",
      url: "/api/v1/app-entitlements",
      headers: headers(admin),
      payload: { app_id: appThree.id, expires_at: Date.now() + 60_000 },
    });
    expect(expiring.statusCode).toBe(201);
    const expiringId = (expiring.json() as { id: string }).id;
    const expiringApproved = await app.inject({
      method: "POST",
      url: `/api/v1/app-entitlements/${expiringId}/approve`,
      headers: headers(approver),
      payload: {},
    });
    expect(expiringApproved.statusCode).toBe(200);
    harness.ctx.sqlite
      .query("UPDATE app_entitlements SET expires_at = ? WHERE id = ?")
      .run(Date.now() - 1, expiringId);
    const expiredList = await app.inject({
      method: "GET",
      url: `/api/v1/app-entitlements?app_id=${appThree.id}`,
      headers: { cookie: approver.cookie },
    });
    expect(expiredList.statusCode).toBe(200);
    expect((expiredList.json() as { items: Array<{ state: string }> }).items[0]!.state).toBe("expired");
  });

  test("M4B2A-DEPLOY-GATES enforce published release, active profile, entitlement, quota and scope", async () => {
    const admin = await devLogin(app, email("m4b2a-gate-admin"));
    const teamA = await createTeam(admin, "Gate A");
    const teamB = await createTeam(admin, "Gate B");
    setQuotas(admin.orgId, teamA, { deployments: 20 });
    setQuotas(admin.orgId, teamB, { deployments: 20 });
    const teamAdmin = await inviteRole(admin, "team_admin");
    await addTeamMember(admin, teamA, teamAdmin, "team_admin");

    const application = await createApp(admin, teamA);
    const draft = await createRelease(admin, application.id, { publish: false });
    const unpublished = await deploy(admin, application.id, draft.id, SHARED_PROFILE);
    expect(unpublished.statusCode).toBe(412);
    expect((unpublished.json() as ErrorBody).error.reason).toBe("release_not_published");

    const published = await createRelease(admin, application.id);
    const inactiveProfile = await createRuntimeProfile(admin, { status: "inactive" });
    const inactive = await deploy(admin, application.id, published.id, inactiveProfile.id);
    expect(inactive.statusCode).toBe(412);
    expect((inactive.json() as ErrorBody).error.reason).toBe("runtime_profile_inactive");

    setQuotas(admin.orgId, teamA, { deployments: 0 });
    const overQuota = await deploy(admin, application.id, published.id, SHARED_PROFILE);
    expect(overQuota.statusCode).toBe(409);
    expect((overQuota.json() as ErrorBody).error.reason).toBe("app_quota_exceeded");

    setQuotas(admin.orgId, teamA, { deployments: 20 });
    const shared = await deploy(admin, application.id, published.id, SHARED_PROFILE);
    expect(shared.statusCode).toBe(201);
    expect((shared.json() as { status: string }).status).toBe("running");

    const dedicatedWithoutGrant = await deploy(admin, application.id, published.id, DEDICATED_PROFILE);
    expect(dedicatedWithoutGrant.statusCode).toBe(403);
    expect((dedicatedWithoutGrant.json() as ErrorBody).error.reason).toBe("app_entitlement_required");

    insertApprovedEntitlement(admin.orgId, admin.userId, teamA, application.id);
    const dedicated = await deploy(admin, application.id, published.id, DEDICATED_PROFILE);
    expect(dedicated.statusCode).toBe(201);
    expect((dedicated.json() as { mode: string }).mode).toBe("dedicated");

    const teamBApplication = await createApp(admin, teamB);
    const teamBRelease = await createRelease(admin, teamBApplication.id);
    const crossTeam = await deploy(teamAdmin, teamBApplication.id, teamBRelease.id, SHARED_PROFILE);
    expect(crossTeam.statusCode).toBe(403);
    expect(deniedAuditCount(teamBApplication.id)).toBeGreaterThanOrEqual(1);

    const otherAdmin = await devLogin(app, email("m4b2a-gate-other"));
    const otherTeam = defaultTeamId(otherAdmin.orgId);
    setQuotas(otherAdmin.orgId, otherTeam);
    const otherApp = await createApp(otherAdmin, otherTeam);
    const otherRelease = await createRelease(otherAdmin, otherApp.id);
    const otherDeployment = await deploy(otherAdmin, otherApp.id, otherRelease.id, SHARED_PROFILE);
    expect(otherDeployment.statusCode).toBe(201);
    const crossTenant = await app.inject({
      method: "GET",
      url: `/api/v1/deployments/${(otherDeployment.json() as { id: string }).id}`,
      headers: { cookie: admin.cookie },
    });
    expect(crossTenant.statusCode).toBe(404);
    expect((crossTenant.json() as ErrorBody).error.code).toBe("not_found");
  });

  test("M4B2A-DEPLOY-IDEMPOTENCY replays the same result and rejects a different payload", async () => {
    const admin = await devLogin(app, email("m4b2a-deploy-idem"));
    const teamId = defaultTeamId(admin.orgId);
    setQuotas(admin.orgId, teamId);
    const application = await createApp(admin, teamId);
    const release = await createRelease(admin, application.id);
    const key = crypto.randomUUID();

    const first = await deploy(admin, application.id, release.id, SHARED_PROFILE, key);
    expect(first.statusCode).toBe(201);
    const firstDeployment = first.json() as { id: string; status: string; release_id: string };
    expect(firstDeployment.status).toBe("running");
    expect(firstDeployment.release_id).toBe(release.id);

    const replay = await deploy(admin, application.id, release.id, SHARED_PROFILE, key);
    expect(replay.statusCode).toBe(200);
    expect(replay.headers["idempotency-replayed"]).toBe("true");
    expect((replay.json() as { id: string }).id).toBe(firstDeployment.id);

    const conflict = await deploy(admin, application.id, release.id, DEDICATED_PROFILE, key);
    expect(conflict.statusCode).toBe(409);
    expect((conflict.json() as ErrorBody).error.code).toBe("idempotency_conflict");
    expect(countRows("deployments", "org_id = ? AND app_id = ?", [admin.orgId, application.id])).toBe(1);
  });

  test("M4B2A-DEPLOY-LIFECYCLE enforces transitions, confirmation, rollback history and idempotency", async () => {
    const admin = await devLogin(app, email("m4b2a-lifecycle-admin"));
    const teamId = defaultTeamId(admin.orgId);
    setQuotas(admin.orgId, teamId);
    const application = await createApp(admin, teamId);
    const releaseV1 = await createRelease(admin, application.id, { label: "v1" });
    const releaseV2 = await createRelease(admin, application.id, { label: "v2" });
    expect(releaseV1.version).toBe(1);
    expect(releaseV2.version).toBe(2);

    const deployed = await deploy(admin, application.id, releaseV2.id, SHARED_PROFILE);
    expect(deployed.statusCode).toBe(201);
    const source = deployed.json() as { id: string; status: string; release_id: string };
    expect(source.status).toBe("running");

    const missingConfirmation = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${source.id}/delete`,
      headers: headers(admin),
      payload: {},
    });
    expect(missingConfirmation.statusCode).toBe(400);
    expect((missingConfirmation.json() as ErrorBody).error.code).toBe("validation_failed");

    const wrongConfirmation = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${source.id}/delete`,
      headers: headers(admin),
      payload: { confirm: true, confirm_deployment_id: crypto.randomUUID() },
    });
    expect(wrongConfirmation.statusCode).toBe(400);
    expect((wrongConfirmation.json() as ErrorBody).error.code).toBe("validation_failed");

    const deleteRunning = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${source.id}/delete`,
      headers: headers(admin),
      payload: { confirm: true, confirm_deployment_id: source.id },
    });
    expect(deleteRunning.statusCode).toBe(409);
    expect((deleteRunning.json() as ErrorBody).error.reason).toBe("invalid_state_transition");

    const sameReleaseRollback = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${source.id}/rollback`,
      headers: { ...headers(admin), "idempotency-key": crypto.randomUUID() },
      payload: { release_id: releaseV2.id, ...deploymentConfirmation(source.id) },
    });
    expect(sameReleaseRollback.statusCode).toBe(409);

    const missingStopConfirmation = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${source.id}/stop`,
      headers: headers(admin),
      payload: {},
    });
    expect(missingStopConfirmation.statusCode).toBe(400);
    expect((missingStopConfirmation.json() as ErrorBody).error.code).toBe("validation_failed");

    const wrongStopConfirmation = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${source.id}/stop`,
      headers: headers(admin),
      payload: { confirm: true, confirm_deployment_id: crypto.randomUUID() },
    });
    expect(wrongStopConfirmation.statusCode).toBe(400);
    expect((wrongStopConfirmation.json() as ErrorBody).error.code).toBe("validation_failed");

    const missingRollbackConfirmation = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${source.id}/rollback`,
      headers: { ...headers(admin), "idempotency-key": crypto.randomUUID() },
      payload: { release_id: releaseV1.id },
    });
    expect(missingRollbackConfirmation.statusCode).toBe(400);
    expect((missingRollbackConfirmation.json() as ErrorBody).error.code).toBe("validation_failed");

    const rollbackKey = crypto.randomUUID();
    const rollback = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${source.id}/rollback`,
      headers: { ...headers(admin), "idempotency-key": rollbackKey },
      payload: { release_id: releaseV1.id, ...deploymentConfirmation(source.id) },
    });
    expect(rollback.statusCode).toBe(201);
    const rolledBack = rollback.json() as { id: string; status: string; release_id: string; release_version: number };
    expect(rolledBack.id).not.toBe(source.id);
    expect(rolledBack.status).toBe("running");
    expect(rolledBack.release_id).toBe(releaseV1.id);
    expect(rolledBack.release_version).toBe(1);

    const sourceAfterRollback = harness.ctx.sqlite
      .query<{ status: string; release_id: string }, [string]>("SELECT status, release_id FROM deployments WHERE id = ?")
      .get(source.id)!;
    expect(sourceAfterRollback.status).toBe("stopped");
    expect(sourceAfterRollback.release_id).toBe(releaseV2.id);

    const rollbackReplay = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${source.id}/rollback`,
      headers: { ...headers(admin), "idempotency-key": rollbackKey },
      payload: { release_id: releaseV1.id, ...deploymentConfirmation(source.id) },
    });
    expect(rollbackReplay.statusCode).toBe(200);
    expect((rollbackReplay.json() as { id: string }).id).toBe(rolledBack.id);

    const rollbackConflict = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${source.id}/rollback`,
      headers: { ...headers(admin), "idempotency-key": rollbackKey },
      payload: { release_id: releaseV2.id, ...deploymentConfirmation(source.id) },
    });
    expect(rollbackConflict.statusCode).toBe(409);
    expect((rollbackConflict.json() as ErrorBody).error.code).toBe("idempotency_conflict");

    const stopped = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${rolledBack.id}/stop`,
      headers: headers(admin),
      payload: deploymentConfirmation(rolledBack.id),
    });
    expect(stopped.statusCode).toBe(200);
    expect((stopped.json() as { status: string }).status).toBe("stopped");
    const stoppedAgain = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${rolledBack.id}/stop`,
      headers: headers(admin),
      payload: deploymentConfirmation(rolledBack.id),
    });
    expect(stoppedAgain.statusCode).toBe(200);
    expect((stoppedAgain.json() as { status: string }).status).toBe("stopped");

    const deleted = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${rolledBack.id}/delete`,
      headers: headers(admin),
      payload: { confirm: true, confirm_deployment_id: rolledBack.id },
    });
    expect(deleted.statusCode).toBe(200);
    expect((deleted.json() as { status: string }).status).toBe("deleted");
    const deletedAgain = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${rolledBack.id}/delete`,
      headers: headers(admin),
      payload: { confirm: true, confirm_deployment_id: rolledBack.id },
    });
    expect(deletedAgain.statusCode).toBe(200);
    expect((deletedAgain.json() as { status: string }).status).toBe("deleted");
    const stopDeleted = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${rolledBack.id}/stop`,
      headers: headers(admin),
      payload: deploymentConfirmation(rolledBack.id),
    });
    expect(stopDeleted.statusCode).toBe(409);

    expect(countRows("releases", "org_id = ? AND resource_id = ?", [admin.orgId, application.id])).toBe(2);
    expect(countRows("deployments", "org_id = ? AND app_id = ?", [admin.orgId, application.id])).toBe(2);
    expect(
      countRows(
        "deployment_events",
        "org_id = ? AND deployment_id IN (?, ?)",
        [admin.orgId, source.id, rolledBack.id],
      ),
    ).toBeGreaterThanOrEqual(8);
  });

  test("M4B2A-DEPLOY-EVENTS paginate with status, reason and actor metadata", async () => {
    const admin = await devLogin(app, email("m4b2a-events-admin"));
    const teamId = defaultTeamId(admin.orgId);
    setQuotas(admin.orgId, teamId);
    const application = await createApp(admin, teamId);
    const release = await createRelease(admin, application.id);
    const deployed = await deploy(admin, application.id, release.id, SHARED_PROFILE);
    expect(deployed.statusCode).toBe(201);
    const deploymentId = (deployed.json() as { id: string }).id;

    const firstPage = await app.inject({
      method: "GET",
      url: `/api/v1/deployments/${deploymentId}/events?limit=2`,
      headers: { cookie: admin.cookie },
    });
    expect(firstPage.statusCode).toBe(200);
    const firstBody = firstPage.json() as {
      items: Array<{
        seq: number;
        to_status: string;
        reason: string | null;
        actor_id: string | null;
        request_id: string | null;
        audit_id: string | null;
      }>;
      next_cursor: string | null;
    };
    expect(firstBody.items.map((item) => item.seq)).toEqual([1, 2]);
    expect(firstBody.next_cursor).toBe("2");
    for (const item of firstBody.items) {
      expect(item.reason).toBeTruthy();
      expect(item.actor_id).toBe(admin.userId);
    }

    const secondPage = await app.inject({
      method: "GET",
      url: `/api/v1/deployments/${deploymentId}/events?limit=2&cursor=${firstBody.next_cursor}`,
      headers: { cookie: admin.cookie },
    });
    expect(secondPage.statusCode).toBe(200);
    const secondBody = secondPage.json() as {
      items: Array<{
        seq: number;
        to_status: string;
        reason: string | null;
        actor_id: string | null;
        request_id: string | null;
        audit_id: string | null;
      }>;
      next_cursor: string | null;
    };
    expect(secondBody.items.map((item) => item.seq)).toEqual([3, 4]);
    expect(secondBody.next_cursor).toBeNull();
    expect([...firstBody.items, ...secondBody.items].map((item) => item.to_status)).toEqual([
      "queued",
      "provisioning",
      "deploying",
      "running",
    ]);
    for (const item of secondBody.items) {
      expect(item.reason).toBeTruthy();
      expect(item.actor_id).toBe(admin.userId);
    }

    const audit = harness.ctx.sqlite
      .query<{ id: string; request_id: string | null }, [string, string]>(
        "SELECT id, request_id FROM audit_logs WHERE action = 'deployment.created' AND resource_id = ? AND org_id = ?",
      )
      .get(deploymentId, admin.orgId);
    expect(audit).toBeTruthy();
    expect(countRows("audit_logs", "action = 'deployment.created' AND resource_id = ?", [deploymentId])).toBe(1);
    const events = [...firstBody.items, ...secondBody.items];
    expect(new Set(events.map((item) => item.audit_id))).toEqual(new Set([audit!.id]));
    expect(new Set(events.map((item) => item.request_id))).toEqual(new Set([audit!.request_id]));
  });

  test("M4B2A-ACCESS-TICKET is short-lived and bound to deployment, org and user", async () => {
    const admin = await devLogin(app, email("m4b2a-ticket-admin"));
    const teamId = defaultTeamId(admin.orgId);
    setQuotas(admin.orgId, teamId);
    const application = await createApp(admin, teamId);
    const release = await createRelease(admin, application.id);
    const deployed = await deploy(admin, application.id, release.id, SHARED_PROFILE);
    expect(deployed.statusCode).toBe(201);
    const deploymentId = (deployed.json() as { id: string }).id;
    const runner = harness.ctx.deploymentRunner as MockDeploymentRunner;
    runner.script(deploymentId, {
      status: "running",
      url: `http://app-gateway.opencode-gateway.svc.cluster.local:8080/shared-runtime/${deploymentId}/`,
    });

    const issued = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${deploymentId}/access-ticket`,
      headers: headers(admin),
      payload: {},
    });
    expect(issued.statusCode).toBe(200);
    const ticket = issued.json() as {
      access_ticket: string;
      deployment_id: string;
      expires_in: number;
      url: string | null;
    };
    expect(ticket.deployment_id).toBe(deploymentId);
    expect(ticket.expires_in).toBe(60);
    expect(ticket.url).toBe(`http://app-gateway.opencode-gateway.svc.cluster.local:8080/shared-runtime/${deploymentId}/`);
    const persisted = harness.ctx.sqlite
      .query<{ url: string | null }, [string]>("SELECT url FROM deployments WHERE id = ?")
      .get(deploymentId);
    expect(persisted?.url).toBe(ticket.url);
    const claims = verifyDeploymentTicket(harness.env, ticket.access_ticket, {
      deploymentId,
      orgId: admin.orgId,
      userId: admin.userId,
    });
    expect(claims.deployment_id).toBe(deploymentId);
    expect(claims.exp - claims.iat).toBe(60);

    expect(() =>
      verifyDeploymentTicket(harness.env, ticket.access_ticket, {
        deploymentId: crypto.randomUUID(),
        orgId: admin.orgId,
        userId: admin.userId,
      }),
    ).toThrow("ticket deployment mismatch");
    expect(() =>
      verifyDeploymentTicket(harness.env, ticket.access_ticket, {
        deploymentId,
        orgId: crypto.randomUUID(),
        userId: admin.userId,
      }),
    ).toThrow("ticket principal mismatch");
    expect(() =>
      verifyDeploymentTicket(harness.env, ticket.access_ticket, {
        deploymentId,
        orgId: admin.orgId,
        userId: crypto.randomUUID(),
      }),
    ).toThrow("ticket principal mismatch");

    const expired = signTicket(
      harness.env.TICKET_SECRET,
      {
        iss: harness.env.PUBLIC_BASE_URL,
        aud: `deployment:${deploymentId}`,
        sub: admin.userId,
        tenant: admin.orgId,
        org: admin.orgId,
        user: admin.userId,
        deployment_id: deploymentId,
      },
      -1,
    );
    expect(() =>
      verifyDeploymentTicket(harness.env, expired.token, {
        deploymentId,
        orgId: admin.orgId,
        userId: admin.userId,
      }),
    ).toThrow("invalid or expired ticket");

    const otherAdmin = await devLogin(app, email("m4b2a-ticket-other"));
    const otherTeam = defaultTeamId(otherAdmin.orgId);
    setQuotas(otherAdmin.orgId, otherTeam);
    const otherApplication = await createApp(otherAdmin, otherTeam);
    const otherRelease = await createRelease(otherAdmin, otherApplication.id);
    const otherDeployment = await deploy(otherAdmin, otherApplication.id, otherRelease.id, SHARED_PROFILE);
    const crossTenantTicket = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${(otherDeployment.json() as { id: string }).id}/access-ticket`,
      headers: headers(admin),
      payload: {},
    });
    expect(crossTenantTicket.statusCode).toBe(404);
  });

  test("M4B2B-ACCESS-TICKET uses dedicated Service URLs, stored fallback, and fails closed without an entrypoint", async () => {
    const admin = await devLogin(app, email("m4b2b-ticket-admin"));
    const teamId = defaultTeamId(admin.orgId);
    setQuotas(admin.orgId, teamId);
    const application = await createApp(admin, teamId);
    const release = await createRelease(admin, application.id);
    insertApprovedEntitlement(admin.orgId, admin.userId, teamId, application.id);
    const deployed = await deploy(admin, application.id, release.id, DEDICATED_PROFILE);
    expect(deployed.statusCode).toBe(201);
    const deploymentId = (deployed.json() as { id: string }).id;
    const dedicatedUrl = `http://${deploymentId}-svc.opencode-tenant-${admin.orgId.slice(0, 8)}.svc.cluster.local/`;
    const runner = harness.ctx.deploymentRunner as MockDeploymentRunner;

    runner.script(deploymentId, { status: "running", url: dedicatedUrl });
    const issued = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${deploymentId}/access-ticket`,
      headers: headers(admin),
      payload: {},
    });
    expect(issued.statusCode).toBe(200);
    expect((issued.json() as { url: string | null }).url).toBe(dedicatedUrl);
    expect(
      harness.ctx.sqlite.query<{ url: string | null }, [string]>("SELECT url FROM deployments WHERE id = ?")
        .get(deploymentId)?.url,
    ).toBe(dedicatedUrl);

    runner.script(deploymentId, { status: "running", url: null });
    const fallback = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${deploymentId}/access-ticket`,
      headers: headers(admin),
      payload: {},
    });
    expect(fallback.statusCode).toBe(200);
    expect((fallback.json() as { url: string | null }).url).toBe(dedicatedUrl);

    const noEntryApplication = await createApp(admin, teamId);
    const noEntryRelease = await createRelease(admin, noEntryApplication.id);
    const noEntryDeployment = await deploy(admin, noEntryApplication.id, noEntryRelease.id, SHARED_PROFILE);
    expect(noEntryDeployment.statusCode).toBe(201);
    const noEntryId = (noEntryDeployment.json() as { id: string }).id;
    runner.script(noEntryId, { status: "running", url: null });
    const unavailable = await app.inject({
      method: "POST",
      url: `/api/v1/deployments/${noEntryId}/access-ticket`,
      headers: headers(admin),
      payload: {},
    });
    expect(unavailable.statusCode).toBe(503);
    expect((unavailable.json() as ErrorBody).error.code).toBe("orchestrator_unavailable");
  });

  test("M4B2A-RUNNER mock is explicit and K8s/unconfigured runners fail closed", async () => {
    const mock = new MockDeploymentRunner();
    mock.script("deployment-test", { status: "degraded", reason: "scripted_degraded" });
    const request = {
      deploymentId: "deployment-test",
      orgId: crypto.randomUUID(),
      teamId: crypto.randomUUID(),
      appId: crypto.randomUUID(),
      releaseId: crypto.randomUUID(),
      runtimeProfileId: SHARED_PROFILE,
      mode: "shared" as const,
      runtime: { image: "registry.example/runtime:test", cpu: "500m", memory: "512Mi", port: 3000 },
      netpolProfile: "shared-default",
      pvcRetainDays: 0,
      url: null,
    };
    expect(await mock.provision(request)).toEqual({ status: "degraded", reason: "scripted_degraded" });
    expect(await mock.stop(request)).toEqual({ status: "stopped", url: null });

    const k8s = new K8sDeploymentRunner({ kubeconfig: `${process.cwd()}/.does-not-exist/kubeconfig` });
    for (const result of [
      await k8s.provision(request),
      await k8s.reconcile(request),
      await k8s.stop(request),
      await k8s.delete(request),
      await k8s.status(request),
    ]) {
      expect(result.status).toBe("failed");
      expect(result.reason).toBe("kubeconfig_not_configured");
      expect(result.metadata).toMatchObject({ safe_failure: true, runner: "k8s" });
    }

    const unconfigured = selectDeploymentRunner({ ...harness.env, NODE_ENV: "production", DEPLOYMENT_RUNNER: undefined });
    const unconfiguredResult = await unconfigured.provision(request);
    expect(unconfiguredResult.status).toBe("failed");
    expect(["kubeconfig_not_configured", "kubernetes_unavailable"]).toContain(unconfiguredResult.reason ?? "");
    expect(() =>
      selectDeploymentRunner({ ...harness.env, NODE_ENV: "production", DEPLOYMENT_RUNNER: "mock" }),
    ).toThrow("DEPLOYMENT_RUNNER=mock is forbidden outside test/development");
  });

  test("M4B2A-ME exposes the app permission contract and no runtime permission aliases", async () => {
    const admin = await devLogin(app, email("m4b2a-me-admin"));
    const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: admin.cookie } });
    expect(me.statusCode).toBe(200);
    const permissions = (me.json() as { permissions: string[] }).permissions;
    expect(permissions).toEqual(expect.arrayContaining([
      "app.read",
      "app.use",
      "app.create",
      "app.manage",
      "app.publish",
      "app.deploy",
      "app.deployment.read",
      "app.deployment.manage",
      "app.entitlement.read",
      "app.entitlement.apply",
      "app.entitlement.approve",
      "app.entitlement.revoke",
    ]));
    expect(permissions.some((permission) => permission.startsWith("runtime."))).toBe(false);
  });
  test("M4B2A-HEADER ignores forged x-oc identity headers", async () => {
    const admin = await devLogin(app, email("m4b2a-header-admin"));
    const viewer = await inviteRole(admin, "viewer");
    const me = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: {
        cookie: viewer.cookie,
        "x-oc-org-id": admin.orgId,
        "x-oc-user-id": admin.userId,
        "x-oc-role": "org_admin",
        "x-oc-roles": "org_admin",
      },
    });
    expect(me.statusCode).toBe(200);
    const body = me.json() as { user: { id: string }; active_role: string; permissions: string[] };
    expect(body.user.id).toBe(viewer.userId);
    expect(body.active_role).toBe("viewer");
    expect(body.permissions).toContain("app.read");
    expect(body.permissions).not.toContain("app.manage");
  });
});
