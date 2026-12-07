// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { KubeConfig, CustomObjectsApi } from "@kubernetes/client-node";
import type { Provisioner } from "./types";
import type { WorkspaceRuntimeSpec } from "./types";

const GROUP = "workspace.opencode.cloud";
const VERSION = "v1alpha1";
const PLURAL = "opencodeworkspaces";

/** Stable tenant namespace shared by all M4b2 workloads and runtime resources. */
export function tenantNamespace(orgId: string): string {
  const suffix = orgId.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 8);
  return `opencode-tenant-${suffix}`;
}

function isConflict(error: unknown): boolean {
  const status = (error as { statusCode?: number; response?: { statusCode?: number } }).statusCode
    ?? (error as { response?: { statusCode?: number } }).response?.statusCode;
  return status === 409;
}

/**
 * Control-plane CR writer. The operator owns Namespace/ResourceQuota/LimitRange/
 * NetworkPolicy/ServiceAccount/RBAC/Pod/PVC reconciliation; this client only upserts the desired
 * OpencodeWorkspace contract and never creates a Pod directly.
 */
export class K8sProvisioner implements Provisioner {
  readonly kind = "k8s" as const;
  private readonly api: CustomObjectsApi;

  constructor(options: { kubeconfig?: string } = {}) {
    const config = new KubeConfig();
    if (options.kubeconfig) config.loadFromFile(options.kubeconfig);
    else config.loadFromDefault();
    this.api = config.makeApiClient(CustomObjectsApi);
  }

  async ensure(workspace: WorkspaceRuntimeSpec): Promise<void> {
    await this.apply(workspace);
  }

  async start(workspace: WorkspaceRuntimeSpec): Promise<void> {
    await this.apply({ ...workspace, desiredState: "running" });
  }

  async stop(workspace: WorkspaceRuntimeSpec): Promise<void> {
    await this.apply({ ...workspace, desiredState: "stopped" });
  }

  async destroy(workspace: WorkspaceRuntimeSpec): Promise<void> {
    await this.apply({ ...workspace, desiredState: "deleting" });
  }

  async cancelDestroy(workspace: WorkspaceRuntimeSpec): Promise<void> {
    await this.apply({ ...workspace, desiredState: "running" });
  }

  private body(workspace: WorkspaceRuntimeSpec): Record<string, unknown> {
    return {
      apiVersion: `${GROUP}/${VERSION}`,
      kind: "OpencodeWorkspace",
      metadata: {
        name: workspace.id,
        namespace: tenantNamespace(workspace.orgId),
        labels: {
          "opendream.cloud/org-id": workspace.orgId,
          "opendream.cloud/workspace-id": workspace.id,
          "opendream.cloud/owner-user-id": workspace.ownerUserId,
          ...(workspace.teamId ? { "opendream.cloud/team-id": workspace.teamId } : {}),
        },
      },
      spec: {
        owner: { userId: workspace.ownerUserId, orgId: workspace.orgId },
        size: "4C8G",
        image: {
          repository: workspace.image,
          ...(workspace.imageDigest.startsWith("sha256:") ? { digest: workspace.imageDigest } : {}),
        },
        persistence: {
          mode: "pvc",
          size: workspace.pvcSize,
          reclaimPolicy: "retain",
        },
        desiredState: workspace.desiredState,
        ...(workspace.snapshotId ? { snapshotId: workspace.snapshotId, snapshotConfirmed: workspace.snapshotConfirmed === true } : {}),
      },
    };
  }

  private async apply(workspace: WorkspaceRuntimeSpec): Promise<void> {
    const namespace = tenantNamespace(workspace.orgId);
    const body = this.body(workspace);
    try {
      await this.api.createNamespacedCustomObject(GROUP, VERSION, namespace, PLURAL, body, undefined, undefined, "opendream-control-plane");
    } catch (error) {
      if (!isConflict(error)) throw error;
      await this.api.patchNamespacedCustomObject(
        GROUP,
        VERSION,
        namespace,
        PLURAL,
        workspace.id,
        { spec: (body as { spec: unknown }).spec },
        undefined,
        "opendream-control-plane",
        undefined,
        { headers: { "content-type": "application/merge-patch+json" } },
      );
    }
  }
}
