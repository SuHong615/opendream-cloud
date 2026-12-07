// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { WorkspaceRuntimeSpec } from "../provisioner/types";
import type { WorkspaceRow } from "./workspaces";
import type { RuntimeQuotaProblem } from "../repositories/runtime-quotas";
import { ApiError } from "../lib/errors";

export const WORKSPACE_RUNTIME_RESOURCES = {
  vcpu: 4,
  memoryMb: 8 * 1024,
  pvcCount: 1,
} as const;

/** Build the stable contract consumed by both the mock and the M4b2 operator. */
export function workspaceRuntimeSpec(
  workspace: WorkspaceRow,
  desiredState: WorkspaceRuntimeSpec["desiredState"],
  overrides: Partial<WorkspaceRuntimeSpec> = {},
): WorkspaceRuntimeSpec {
  return {
    id: workspace.id,
    orgId: workspace.org_id,
    ownerUserId: workspace.owner_user_id,
    teamId: workspace.team_id,
    displayName: workspace.display_name,
    host: workspace.host,
    image: workspace.image,
    imageDigest: workspace.image_digest,
    cpu: workspace.cpu_request,
    memory: workspace.mem_request,
    pvcName: workspace.pvc_name ?? `ws-${workspace.id}`,
    pvcSize: workspace.pvc_size,
    desiredState,
    snapshotId: workspace.snapshot_id,
    snapshotConfirmed: workspace.snapshot_confirmed === true || Number(workspace.snapshot_confirmed) === 1,
    ...overrides,
  };
}

export function runtimeQuotaError(problem: RuntimeQuotaProblem): ApiError {
  return new ApiError({
    code: "quota_exceeded",
    reason: "ws_quota_exceeded",
    status: 403,
    message: problem.message,
    details: problem.details,
  });
}