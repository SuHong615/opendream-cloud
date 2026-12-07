// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { WorkspaceState } from "../lib/constants";

export interface ProvisionerHooks {
  transition: (
    workspaceId: string,
    orgId: string,
    from: WorkspaceState[],
    to: WorkspaceState,
    opts?: { reason?: string; message?: string; type?: string },
  ) => void | Promise<void>;
  confirmSnapshot: (workspaceId: string, orgId: string, snapshotId: string) => void | Promise<void>;
}

/** Control-plane view of the data-plane contract consumed by the workspace operator. */
export interface WorkspaceRuntimeSpec {
  id: string;
  orgId: string;
  ownerUserId: string;
  teamId: string | null;
  displayName: string;
  host: string;
  image: string;
  imageDigest: string;
  cpu: string;
  memory: string;
  pvcName: string;
  pvcSize: string;
  desiredState: "running" | "stopped" | "deleting";
  snapshotId?: string | null;
  snapshotConfirmed?: boolean;
}

export interface Provisioner {
  readonly kind: "mock" | "k8s";
  ensure(workspace: WorkspaceRuntimeSpec): Promise<void>;
  start(workspace: WorkspaceRuntimeSpec): Promise<void>;
  stop(workspace: WorkspaceRuntimeSpec): Promise<void>;
  destroy(workspace: WorkspaceRuntimeSpec, scheduledAtMs: number): Promise<void>;
  cancelDestroy(workspace: WorkspaceRuntimeSpec): Promise<void>;
}
