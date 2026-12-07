// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { CoreV1Api, CustomObjectsApi, KubeConfig } from "@kubernetes/client-node";
import type { Provisioner } from "./types";
import type { WorkspaceRuntimeSpec } from "./types";

const GROUP = "workspace.opencode.cloud";
const VERSION = "v1alpha1";
const PLURAL = "opencodeworkspaces";
const ORG_LABEL = "opendream.cloud/org-id";

type NamespaceClient = Pick<CoreV1Api, "readNamespace" | "createNamespace">;
type CustomObjectsWriter = Pick<
  CustomObjectsApi,
  "createNamespacedCustomObject" | "patchNamespacedCustomObject"
>;

/** Stable tenant namespace shared by all M4b2 workloads and runtime resources. */
export function tenantNamespace(orgId: string): string {
  const trimmed = orgId.trim().toLowerCase().replace(/^-+|-+$/g, "").slice(0, 8);
  const suffix = trimmed.replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "") || "unknown";
  return `opencode-tenant-${suffix}`;
}

function httpStatus(error: unknown): number | undefined {
  return (error as { statusCode?: number }).statusCode
    ?? (error as { code?: number }).code
    ?? (error as { response?: { statusCode?: number } }).response?.statusCode;
}

function isConflict(error: unknown): boolean {
  return httpStatus(error) === 409;
}

function isNotFound(error: unknown): boolean {
  return httpStatus(error) === 404;
}

/**
 * Control-plane CR writer. The operator owns ResourceQuota/LimitRange/NetworkPolicy/ServiceAccount/
 * RBAC/Pod/PVC reconciliation; this client bootstraps and protects the tenant namespace, then
 * upserts the OpencodeWorkspace contract. It never creates a Pod directly.
 */
export class K8sProvisioner implements Provisioner {
  readonly kind = "k8s" as const;
  private readonly api: CustomObjectsWriter;
  private readonly coreApi: NamespaceClient;

  constructor(options: {
    kubeconfig?: string;
    coreApi?: NamespaceClient;
    customObjectsApi?: CustomObjectsWriter;
  } = {}) {
    if (Boolean(options.coreApi) !== Boolean(options.customObjectsApi)) {
      throw new Error("coreApi and customObjectsApi must be provided together");
    }
    if (options.coreApi && options.customObjectsApi) {
      this.coreApi = options.coreApi;
      this.api = options.customObjectsApi;
      return;
    }

    const config = new KubeConfig();
    if (options.kubeconfig) config.loadFromFile(options.kubeconfig);
    else config.loadFromDefault();
    this.coreApi = config.makeApiClient(CoreV1Api);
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

  private assertTenantOwner(name: string, labels: Record<string, string> | undefined, orgId: string): void {
    const actualOrgId = labels?.[ORG_LABEL];
    if (actualOrgId === orgId) return;
    throw new Error(
      `tenant namespace ${name} is already assigned to org ${actualOrgId ?? "<unlabeled>"}; refusing to reuse it for org ${orgId}`,
    );
  }

  private async ensureTenantNamespace(orgId: string): Promise<string> {
    if (!orgId.trim()) throw new Error("tenant namespace requires a non-empty org id");
    const name = tenantNamespace(orgId);

    try {
      const existing = await this.coreApi.readNamespace(name);
      this.assertTenantOwner(name, existing.body.metadata?.labels, orgId);
      return name;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }

    const desired = {
      apiVersion: "v1",
      kind: "Namespace",
      metadata: {
        name,
        labels: {
          "app.kubernetes.io/managed-by": "workspace-operator",
          "app.kubernetes.io/name": "opencode-tenant",
          "opendream.cloud/org-id": orgId,
          "opencode.cloud/org-id": orgId,
          "pod-security.kubernetes.io/enforce": "restricted",
          "pod-security.kubernetes.io/enforce-version": "latest",
          "pod-security.kubernetes.io/audit": "restricted",
          "pod-security.kubernetes.io/audit-version": "latest",
          "pod-security.kubernetes.io/warn": "restricted",
          "pod-security.kubernetes.io/warn-version": "latest",
        },
      },
    };

    try {
      await this.coreApi.createNamespace(desired, undefined, undefined, "opendream-control-plane");
    } catch (error) {
      if (!isConflict(error)) throw error;
      const raced = await this.coreApi.readNamespace(name);
      this.assertTenantOwner(name, raced.body.metadata?.labels, orgId);
    }
    return name;
  }

  private async apply(workspace: WorkspaceRuntimeSpec): Promise<void> {
    const namespace = await this.ensureTenantNamespace(workspace.orgId);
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
