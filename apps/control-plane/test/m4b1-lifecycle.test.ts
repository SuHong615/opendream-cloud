// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { sweepIdleWorkspaces } from "../src/services/workspace-idle";
import {
  devLogin,
  ensureReady,
  grantWorkspaceEntitlement,
  headers,
  setupHarness,
  type AuthSession,
  type TestHarness,
} from "./helpers/app";

let harness: TestHarness;
let app: FastifyInstance;

beforeAll(async () => {
  harness = await setupHarness({
    MOCK_PROVISION_MS: "5",
    DESTROY_COOLDOWN_MS: "20",
    WORKSPACE_IDLE_TIMEOUT_MS: "1000",
  });
  app = harness.app;
});

afterAll(async () => {
  await harness.close();
});

const email = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;

interface WorkspaceBody {
  id: string;
  display_name: string;
  state: string;
  team_id: string | null;
  error?: { code: string; message: string; retryable?: boolean } | null;
}

interface ErrorBody {
  error: { code: string; reason?: string; details?: Record<string, unknown> };
}

async function createReadyWorkspace(name: string): Promise<{ session: AuthSession; workspace: WorkspaceBody; entitlementId: string; teamId: string }> {
  const session = await devLogin(app, email(name));
  const entitlement = await grantWorkspaceEntitlement(harness.ctx, session);
  const created = await app.inject({
    method: "POST",
    url: "/api/v1/workspaces/me/ensure",
    headers: headers(session),
  });
  expect([200, 202]).toContain(created.statusCode);
  const workspace = created.json() as WorkspaceBody;
  await ensureReady(app, session, workspace.id);
  return { session, workspace, entitlementId: entitlement.id, teamId: entitlement.teamId };
}

async function waitForWorkspaceState(session: AuthSession, workspaceId: string, expected: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${workspaceId}`,
      headers: { cookie: session.cookie },
    });
    if (response.statusCode === 200 && (response.json() as WorkspaceBody).state === expected) return;
    await Bun.sleep(10);
  }
  throw new Error(`workspace ${workspaceId} did not reach ${expected}`);
}

function workspaceRow(workspaceId: string) {
  return harness.ctx.sqlite
    .query<{ state: string; pvc_name: string | null; snapshot_id: string | null; snapshot_confirmed: number; deleted_at: number | null }, [string]>(
      "SELECT state, pvc_name, snapshot_id, snapshot_confirmed, deleted_at FROM workspaces WHERE id = ?",
    )
    .get(workspaceId);
}

function eventTypes(workspaceId: string): string[] {
  return harness.ctx.sqlite
    .query<{ type: string }, [string]>("SELECT type FROM workspace_events WHERE workspace_id = ? ORDER BY seq", )
    .all(workspaceId)
    .map((row) => row.type);
}

function auditCount(action: string, resourceId: string): number {
  const row = harness.ctx.sqlite
    .query<{ c: number }, [string, string]>("SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND resource_id = ?")
    .get(action, resourceId);
  return Number(row?.c ?? 0);
}

async function waitForAudit(action: string, resourceId: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (auditCount(action, resourceId) > 0) return;
    await Bun.sleep(10);
  }
  throw new Error(`audit ${action} for ${resourceId} was not recorded`);
}

function setOrgRuntimeQuota(orgId: string, vcpu: number): void {
  const now = Date.now();
  harness.ctx.sqlite
    .query(
      `INSERT INTO org_quotas
         (org_id, workspaces, members, budget_usd, mcp_servers, vcpu, memory_mb, pvc_count, storage_gb, updated_at)
       VALUES (?, 10, 50, 100, 20, ?, 24576, 4, 80, ?)
       ON CONFLICT(org_id) DO UPDATE SET vcpu = excluded.vcpu, updated_at = excluded.updated_at`,
    )
    .run(orgId, vcpu, now);
}

function setTeamRuntimeQuota(orgId: string, teamId: string, vcpu: number): void {
  const now = Date.now();
  harness.ctx.sqlite
    .query(
      `INSERT INTO team_quotas
         (team_id, org_id, workspaces, members, budget_usd, mcp_servers, vcpu, memory_mb, pvc_count, storage_gb, updated_at)
       VALUES (?, ?, 10, 50, 100, 20, ?, 24576, 4, 80, ?)
       ON CONFLICT(team_id) DO UPDATE SET vcpu = excluded.vcpu, updated_at = excluded.updated_at`,
    )
    .run(teamId, orgId, vcpu, now);
}

describe("P0-M4b1 workspace lifecycle", () => {
  test("idle timeout stops the pod but retains the PVC and records an audit", async () => {
    const { session, workspace } = await createReadyWorkspace("m4b1-idle");
    const old = Date.now() - 60_000;
    harness.ctx.sqlite
      .query("UPDATE workspaces SET idle_since = ?, last_activity_at = ? WHERE id = ?")
      .run(old, old, workspace.id);

    const stopped = await sweepIdleWorkspaces(harness.ctx, Date.now());
    expect(stopped).toBeGreaterThanOrEqual(1);
    await waitForWorkspaceState(session, workspace.id, "stopped");

    const row = workspaceRow(workspace.id);
    expect(row?.pvc_name).toBe(`ws-${workspace.id}`);
    expect(row?.state).toBe("stopped");
    expect(eventTypes(workspace.id)).toContain("stop_requested");
    expect(eventTypes(workspace.id)).toContain("stopped");
    expect(auditCount("workspace.stopped", workspace.id)).toBeGreaterThanOrEqual(1);
  });

  test("manual stop retains the PVC and records stopped event plus audit", async () => {
    const { session, workspace } = await createReadyWorkspace("m4b1-stop");
    const stop = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${workspace.id}/stop`,
      headers: headers(session),
    });
    expect(stop.statusCode).toBe(202);
    await waitForWorkspaceState(session, workspace.id, "stopped");

    expect(workspaceRow(workspace.id)?.pvc_name).toBe(`ws-${workspace.id}`);
    expect(eventTypes(workspace.id)).toContain("stopped");
    expect(auditCount("workspace.stopped", workspace.id)).toBeGreaterThanOrEqual(1);
  });

  test("destroy is rejected while a queued or running task exists", async () => {
    const { session, workspace } = await createReadyWorkspace("m4b1-precheck");
    const now = Date.now();
    harness.ctx.sqlite
      .query(
        `INSERT INTO workspace_tasks (id, org_id, workspace_id, status, title, created_at, updated_at)
         VALUES (?, ?, ?, 'running', 'active build', ?, ?)`,
      )
      .run(crypto.randomUUID(), session.orgId, workspace.id, now, now);

    const response = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${workspace.id}/destroy`,
      headers: headers(session),
      payload: { confirm_name: workspace.display_name, acknowledge_data_loss: true },
    });
    expect(response.statusCode).toBe(409);
    expect((response.json() as ErrorBody).error.reason).toBe("workspace_has_active_tasks");
    expect(workspaceRow(workspace.id)?.snapshot_id).toBeNull();
  });

  test("entitlement gate runs before runtime quota and both create and start return 403 quota errors", async () => {
    const session = await devLogin(app, email("m4b1-quota"));
    setOrgRuntimeQuota(session.orgId, 0);

    // dev-login now bootstraps a creator entitlement. Revoke it so this test still proves the
    // M4a entitlement gate is evaluated before the M4b runtime quota gate.
    const bootstrap = await grantWorkspaceEntitlement(harness.ctx, session);
    const revokeBootstrap = await app.inject({
      method: "POST",
      url: `/api/v1/workspace-entitlements/${bootstrap.id}/revoke`,
      headers: headers(session),
      payload: { reason: "M4b1 entitlement-before-quota test" },
    });
    expect(revokeBootstrap.statusCode).toBe(200);

    const beforeEntitlement = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces/me/ensure",
      headers: headers(session),
    });
    expect(beforeEntitlement.statusCode).toBe(403);
    expect((beforeEntitlement.json() as ErrorBody).error.reason).toBe("entitlement_required");

    const entitlement = await grantWorkspaceEntitlement(harness.ctx, session);
    const quotaDenied = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces/me/ensure",
      headers: headers(session),
    });
    expect(quotaDenied.statusCode).toBe(403);
    const quotaBody = quotaDenied.json() as ErrorBody;
    expect(quotaBody.error.code).toBe("quota_exceeded");
    expect(quotaBody.error.reason).toBe("ws_quota_exceeded");
    expect(quotaBody.error.details?.reason).toBe("org_vcpu_quota_exhausted");

    setOrgRuntimeQuota(session.orgId, 100);
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: headers(session),
      payload: { display_name: "Quota Start" },
    });
    expect([200, 202]).toContain(created.statusCode);
    const workspace = created.json() as WorkspaceBody;
    await ensureReady(app, session, workspace.id);
    const stop = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${workspace.id}/stop`,
      headers: headers(session),
    });
    expect(stop.statusCode).toBe(202);
    await waitForWorkspaceState(session, workspace.id, "stopped");

    setOrgRuntimeQuota(session.orgId, 0);
    const startDenied = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${workspace.id}/start`,
      headers: headers(session),
    });
    expect(startDenied.statusCode).toBe(403);
    expect((startDenied.json() as ErrorBody).error.reason).toBe("ws_quota_exceeded");
    expect(workspace.team_id).toBe(entitlement.teamId);
  });

  test("team quota only counts the attributed team's runtime usage", async () => {
    const session = await devLogin(app, email("m4b1-team-quota"));
    const entitlement = await grantWorkspaceEntitlement(harness.ctx, session);
    setOrgRuntimeQuota(session.orgId, 100);
    setTeamRuntimeQuota(session.orgId, entitlement.teamId, 0);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces/me/ensure",
      headers: headers(session),
    });
    expect(response.statusCode).toBe(403);
    expect((response.json() as ErrorBody).error.details?.reason).toBe("team_vcpu_quota_exhausted");
  });

  test("retry from error records retried event and audit", async () => {
    const { session, workspace } = await createReadyWorkspace("m4b1-retry");
    harness.ctx.sqlite
      .query("UPDATE workspaces SET state = 'error', state_reason = 'provisioner_unavailable' WHERE id = ?")
      .run(workspace.id);

    const retry = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${workspace.id}/start`,
      headers: headers(session),
    });
    expect(retry.statusCode).toBe(202);
    await ensureReady(app, session, workspace.id);
    expect(eventTypes(workspace.id)).toContain("retried");
    expect(auditCount("workspace.retried", workspace.id)).toBeGreaterThanOrEqual(1);
  });

  test("destroy confirms the snapshot before deleting and records destroyed event plus audit", async () => {
    const { session, workspace } = await createReadyWorkspace("m4b1-destroy");
    const destroy = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${workspace.id}/destroy`,
      headers: headers(session),
      payload: {
        confirm_name: workspace.display_name,
        acknowledge_data_loss: true,
        keep_snapshot: true,
      },
    });
    expect(destroy.statusCode).toBe(202);

    let row = workspaceRow(workspace.id);
    for (let i = 0; i < 100 && row?.deleted_at === null; i += 1) {
      await Bun.sleep(10);
      row = workspaceRow(workspace.id);
    }
    expect(row?.deleted_at).not.toBeNull();
    expect(row?.snapshot_id).toBeString();
    expect(row?.snapshot_confirmed).toBe(1);
    expect(eventTypes(workspace.id)).toContain("snapshot_confirmed");
    expect(eventTypes(workspace.id)).toContain("destroyed");
    await waitForAudit("workspace.destroyed", workspace.id);
  });
});