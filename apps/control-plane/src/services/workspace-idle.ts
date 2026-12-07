// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import { getPlatformDatabasePort, withTenantDatabase } from "../db/platform-port";
import { hasActiveWorkspaceTasks } from "../repositories/workspace-tasks";
import { workspaceRuntimeSpec } from "./workspace-runtime";
import {
  findWorkspaceInOrg,
  listIdleWorkspaceCandidates,
  transition,
  workspaceHasAlwaysOnEntitlement,
} from "./workspaces";
import { writeAudit, writeAuditAsync, type AuditInput } from "./audit";

async function auditIdleStop(ctx: AppContext, workspaceId: string, orgId: string): Promise<void> {
  const audit: AuditInput = {
    orgId,
    actorType: "system",
    actorId: null,
    action: "workspace.stopped",
    resourceType: "workspace",
    resourceId: workspaceId,
    outcome: "success",
    detail: { reason: "idle_timeout", pvc_retained: true },
  };
  if (!ctx.postgres) {
    writeAudit(ctx.sqlite, audit);
    return;
  }
  await writeAuditAsync(ctx, audit);
}

/** Stop expired ready/idle workspaces. Always-on and task-active workspaces are never recycled. */
export async function sweepIdleWorkspaces(ctx: AppContext, now = Date.now()): Promise<number> {
  const cutoff = now - ctx.env.WORKSPACE_IDLE_TIMEOUT_MS;
  // Candidate discovery is cross-tenant, so it uses the BYPASSRLS platform connection. All
  // business reads and writes below are repeated inside the candidate tenant's RLS scope.
  const candidates = await listIdleWorkspaceCandidates(getPlatformDatabasePort(ctx), cutoff);
  let stopped = 0;
  for (const candidate of candidates) {
    try {
      const stopping = await withTenantDatabase(ctx, candidate.org_id, async (tx) => {
        const current = await findWorkspaceInOrg(tx, candidate.id, candidate.org_id);
        if (!current || (current.state !== "ready" && current.state !== "idle")) return undefined;
        if (await workspaceHasAlwaysOnEntitlement(tx, current)) return undefined;
        if ((await hasActiveWorkspaceTasks(tx, current.org_id, current.id)) > 0) return undefined;
        return transition(tx, current.id, ["ready", "idle"], "stopping", {
          actorType: "system",
          type: "stop_requested",
          reason: "idle_timeout",
          message: "workspace stopped after the configured idle timeout",
        });
      });
      if (!stopping) continue;
      await ctx.provisioner.stop(workspaceRuntimeSpec(stopping, "stopped"));
      await auditIdleStop(ctx, stopping.id, stopping.org_id);
      stopped += 1;
    } catch (error) {
      // A concurrent start/stop/destroy owns the transition; the next sweep re-evaluates.
      console.warn("[workspace-idle] candidate stop skipped", candidate.id, error instanceof Error ? error.message : String(error));
    }
  }
  return stopped;
}

export function startWorkspaceIdleSweeper(ctx: AppContext): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void sweepIdleWorkspaces(ctx)
      .catch((error) => console.error("[workspace-idle] sweep failed", error))
      .finally(() => {
        running = false;
      });
  }, ctx.env.WORKSPACE_IDLE_SWEEP_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
