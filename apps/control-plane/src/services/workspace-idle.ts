// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import { hasActiveWorkspaceTasks } from "../repositories/workspace-tasks";
import { workspaceRuntimeSpec } from "./workspace-runtime";
import {
  findWorkspace,
  listIdleWorkspaceCandidates,
  transition,
  workspaceHasAlwaysOnEntitlement,
} from "./workspaces";
import { writeAudit, writeAuditAsync, type AuditInput } from "./audit";

function auditIdleStop(ctx: AppContext, workspaceId: string, orgId: string): void {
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
  void writeAuditAsync(ctx, audit).catch((error) => console.error("[audit] idle stop write failed", error));
}

/** Stop expired ready/idle workspaces. Always-on and task-active workspaces are never recycled. */
export async function sweepIdleWorkspaces(ctx: AppContext, now = Date.now()): Promise<number> {
  const cutoff = now - ctx.env.WORKSPACE_IDLE_TIMEOUT_MS;
  const candidates = await listIdleWorkspaceCandidates(ctx.dbPort, cutoff);
  let stopped = 0;
  for (const candidate of candidates) {
    if (await workspaceHasAlwaysOnEntitlement(ctx.dbPort, candidate)) continue;
    if ((await hasActiveWorkspaceTasks(ctx.dbPort, candidate.org_id, candidate.id)) > 0) continue;
    const current = await findWorkspace(ctx.dbPort, candidate.id);
    if (!current || (current.state !== "ready" && current.state !== "idle")) continue;
    try {
      const stopping = await transition(ctx.dbPort, current.id, ["ready", "idle"], "stopping", {
        actorType: "system",
        type: "stop_requested",
        reason: "idle_timeout",
        message: "workspace stopped after the configured idle timeout",
      });
      await ctx.provisioner.stop(workspaceRuntimeSpec(stopping, "stopped"));
      auditIdleStop(ctx, current.id, current.org_id);
      stopped += 1;
    } catch {
      // A concurrent start/stop/destroy owns the transition; the next sweep re-evaluates.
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