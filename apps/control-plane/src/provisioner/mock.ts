// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { Provisioner, ProvisionerHooks, WorkspaceRuntimeSpec } from "./types";

/**
 * Deterministic test/dev provisioner. It never mutates Pods or PVCs directly; the same state
 * transition table as the real operator is used, including snapshot confirmation before delete.
 */
export class MockProvisioner implements Provisioner {
  readonly kind = "mock" as const;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>[]>();

  constructor(
    private readonly hooks: ProvisionerHooks,
    private readonly stepMs: number,
  ) {}

  async ensure(workspace: WorkspaceRuntimeSpec): Promise<void> {
    this.clear(workspace.id);
    this.schedule(workspace.id, () => this.hooks.transition(workspace.id, workspace.orgId, ["provisioning"], "starting", { type: "state_changed" }), this.stepMs);
    this.schedule(workspace.id, () => this.hooks.transition(workspace.id, workspace.orgId, ["starting"], "ready", { type: "provisioned" }), this.stepMs * 2);
  }

  async start(workspace: WorkspaceRuntimeSpec): Promise<void> {
    this.clear(workspace.id);
    this.schedule(workspace.id, () => this.hooks.transition(workspace.id, workspace.orgId, ["starting"], "ready", { type: "provisioned" }), this.stepMs);
  }

  async stop(workspace: WorkspaceRuntimeSpec): Promise<void> {
    this.clear(workspace.id);
    this.schedule(workspace.id, () => this.hooks.transition(workspace.id, workspace.orgId, ["stopping"], "stopped", { type: "stopped" }), this.stepMs);
  }

  async destroy(workspace: WorkspaceRuntimeSpec, scheduledAtMs: number): Promise<void> {
    this.clear(workspace.id);
    const delay = Math.max(10, scheduledAtMs - Date.now());
    this.schedule(workspace.id, () => this.hooks.transition(workspace.id, workspace.orgId, ["stopped", "error", "ready", "idle"], "deleting", { type: "destroy_requested" }), delay);
    this.schedule(workspace.id, async () => {
      if (workspace.snapshotId) await this.hooks.confirmSnapshot(workspace.id, workspace.orgId, workspace.snapshotId);
      await this.hooks.transition(workspace.id, workspace.orgId, ["deleting"], "deleted", { type: "destroyed" });
    }, delay + this.stepMs);
  }

  async cancelDestroy(workspace: WorkspaceRuntimeSpec): Promise<void> {
    this.clear(workspace.id);
  }

  private schedule(workspaceId: string, fn: () => void | Promise<void>, delayMs: number): void {
    const timer = setTimeout(() => {
      try {
        void Promise.resolve(fn()).catch(() => {
          // A concurrent transition or shutdown is authoritative; the real operator reconciles.
        });
      } catch {
        // State was changed concurrently; Mock does not retry.
      }
    }, delayMs);
    timer.unref?.();
    const list = this.timers.get(workspaceId) ?? [];
    list.push(timer);
    this.timers.set(workspaceId, list);
  }

  private clear(workspaceId: string): void {
    for (const timer of this.timers.get(workspaceId) ?? []) clearTimeout(timer);
    this.timers.delete(workspaceId);
  }
}
