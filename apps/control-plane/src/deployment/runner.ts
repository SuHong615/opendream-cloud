// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { CustomObjectsApi, KubeConfig } from "@kubernetes/client-node";
import type { Env } from "../env";
import { tenantNamespace } from "../provisioner/k8s";

export type RunnerDeploymentStatus =
  | "queued"
  | "provisioning"
  | "deploying"
  | "running"
  | "degraded"
  | "stopped"
  | "failed"
  | "deleted";

export interface DeploymentRunnerRuntime {
  image: string;
  cpu: string;
  memory: string;
  envFromSecret?: string;
  port: number;
  storageSize?: string;
}

export interface DeploymentRunnerRequest {
  deploymentId: string;
  orgId: string;
  teamId: string;
  appId: string;
  releaseId: string;
  runtimeProfileId: string;
  mode: "shared" | "dedicated";
  runtime: DeploymentRunnerRuntime;
  netpolProfile: string;
  pvcRetainDays: number;
  url: string | null;
}

export interface DeploymentRunnerResult {
  status: RunnerDeploymentStatus;
  reason?: string;
  url?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Execution boundary owned by M4b2b. The control plane remains the source of truth:
 * implementations may only report observations back through the deployment service.
 */
export interface DeploymentRunner {
  provision(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult>;
  reconcile(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult>;
  stop(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult>;
  delete(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult>;
  status(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult>;
}

/** Explicitly test/development-only runner. Completed states are queued by the test. */
export class MockDeploymentRunner implements DeploymentRunner {
  private readonly queue = new Map<string, DeploymentRunnerResult[]>();

  script(deploymentId: string, ...results: DeploymentRunnerResult[]): void {
    this.queue.set(deploymentId, [...(this.queue.get(deploymentId) ?? []), ...results]);
  }

  reset(): void {
    this.queue.clear();
  }

  private next(deploymentId: string, fallback: DeploymentRunnerResult): DeploymentRunnerResult {
    const result = this.queue.get(deploymentId)?.shift();
    return result ?? fallback;
  }

  async provision(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    return this.next(request.deploymentId, { status: "running", url: request.url });
  }

  async reconcile(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    return this.next(request.deploymentId, { status: "running", url: request.url });
  }

  async stop(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    return this.next(request.deploymentId, { status: "stopped", url: request.url });
  }

  async delete(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    return this.next(request.deploymentId, { status: "deleted", url: request.url });
  }

  async status(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    return this.next(request.deploymentId, { status: "running", url: request.url });
  }
}

const DEPLOYMENT_GROUP = "workspace.opencode.cloud";
const DEPLOYMENT_VERSION = "v1alpha1";
const DEPLOYMENT_PLURAL = "opencodedeployments";
const DEPLOYMENT_KIND = "OpenCodeDeployment";
const FIELD_MANAGER = "opendream-control-plane";

type CustomObjectsWriter = Pick<
  CustomObjectsApi,
  | "createNamespacedCustomObject"
  | "patchNamespacedCustomObject"
  | "getNamespacedCustomObject"
>;

export interface K8sDeploymentRunnerOptions {
  /** Explicit kubeconfig path. When omitted, default in-cluster/kubeconfig discovery is used. */
  kubeconfig?: string;
  /** Test seam: an injected client bypasses kubeconfig loading entirely. */
  customObjectsApi?: CustomObjectsWriter;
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

function recordValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function accessURL(object: Record<string, unknown>): string | null {
  const status = recordValue(object.status);
  const service = stringValue(status.accessService).trim();
  if (!service) return null;
  const path = stringValue(status.accessPath).trim();
  if (!path) return service.replace(/\/+$/u, "");
  if (path === "/") return service.replace(/\/+$/u, "") + "/";
  return service.replace(/\/+$/u, "") + "/" + path.replace(/^\/+/u, "");
}

function runnerPhase(object: Record<string, unknown>): RunnerDeploymentStatus {
  const phase = stringValue(recordValue(object.status).phase).toLowerCase();
  switch (phase) {
    case "queued":
    case "provisioning":
    case "deploying":
    case "running":
    case "degraded":
    case "stopped":
    case "failed":
    case "deleted":
      return phase;
    default:
      // A newly created CR has no status yet. It is explicitly pending, never running.
      return "provisioning";
  }
}

function observation(object: Record<string, unknown>): DeploymentRunnerResult {
  const status = recordValue(object.status);
  const metadata = recordValue(object.metadata);
  return {
    status: runnerPhase(object),
    reason: stringValue(status.reason) || undefined,
    url: accessURL(object),
    metadata: {
      runner: "k8s",
      namespace: stringValue(metadata.namespace) || undefined,
      observed_generation: typeof status.observedGeneration === "number" ? status.observedGeneration : undefined,
      pvc_name: stringValue(status.pvcName) || undefined,
      retained_until: stringValue(status.retainedUntil) || undefined,
    },
  };
}

/**
 * Kubernetes runner for the M4b2b CRD. It writes only OpenCodeDeployment objects;
 * the operator owns Deployment/Pod/Service/PVC/NetworkPolicy reconciliation.
 *
 * Configuration and API failures always return failed. Successful CR creation is not
 * evidence that the workload is running, so provisioning confirms by reading CR status.
 */
export class K8sDeploymentRunner implements DeploymentRunner {
  private readonly api?: CustomObjectsWriter;
  private readonly configReason?: "kubeconfig_not_configured";

  constructor(options: K8sDeploymentRunnerOptions = {}) {
    if (options.customObjectsApi) {
      this.api = options.customObjectsApi;
      return;
    }
    try {
      const config = new KubeConfig();
      if (options.kubeconfig) {
        config.loadFromFile(options.kubeconfig);
      } else {
        config.loadFromDefault();
      }
      if (config.getContexts().length === 0 || config.getCurrentCluster() === null) {
        this.configReason = "kubeconfig_not_configured";
        return;
      }
      this.api = config.makeApiClient(CustomObjectsApi);
    } catch {
      this.configReason = "kubeconfig_not_configured";
    }
  }

  private failure(reason = "kubernetes_unavailable", error?: unknown): DeploymentRunnerResult {
    return {
      status: "failed",
      reason,
      url: null,
      metadata: {
        safe_failure: true,
        runner: "k8s",
        ...(error instanceof Error ? { error_name: error.name } : {}),
      },
    };
  }

  private body(request: DeploymentRunnerRequest): Record<string, unknown> {
    return {
      apiVersion: `${DEPLOYMENT_GROUP}/${DEPLOYMENT_VERSION}`,
      kind: DEPLOYMENT_KIND,
      metadata: {
        name: request.deploymentId,
        namespace: tenantNamespace(request.orgId),
        labels: {
          "app.kubernetes.io/name": "opencode-deployment",
          "app.kubernetes.io/managed-by": "opendream-control-plane",
          "opendream.cloud/org-id": request.orgId,
          "opendream.cloud/team-id": request.teamId,
          "opendream.cloud/deployment-id": request.deploymentId,
        },
      },
      spec: {
        orgId: request.orgId,
        teamId: request.teamId,
        deploymentId: request.deploymentId,
        releaseId: request.releaseId,
        mode: request.mode,
        runtime: {
          image: request.runtime.image,
          cpu: request.runtime.cpu,
          memory: request.runtime.memory,
          ...(request.runtime.envFromSecret ? { envFromSecret: request.runtime.envFromSecret } : {}),
          port: request.runtime.port,
          ...(request.runtime.storageSize ? { storageSize: request.runtime.storageSize } : {}),
        },
        retentionPolicy: { pvcRetainDays: Math.max(0, Math.trunc(request.pvcRetainDays)) },
        netpolProfile: request.netpolProfile,
        desiredState: "running",
      },
    };
  }

  private async read(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    const api = this.api;
    if (!api) return this.failure("kubeconfig_not_configured");
    try {
      const response = await api.getNamespacedCustomObject(
        DEPLOYMENT_GROUP,
        DEPLOYMENT_VERSION,
        tenantNamespace(request.orgId),
        DEPLOYMENT_PLURAL,
        request.deploymentId,
      );
      return observation(recordValue(response.body));
    } catch (error) {
      if (isNotFound(error)) return { status: "deleted", reason: "custom_object_not_found", url: null, metadata: { runner: "k8s" } };
      return this.failure("kubernetes_unavailable", error);
    }
  }

  private async apply(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    const api = this.api;
    if (!api) return this.failure("kubeconfig_not_configured");
    const namespace = tenantNamespace(request.orgId);
    const body = this.body(request);
    try {
      await api.createNamespacedCustomObject(
        DEPLOYMENT_GROUP,
        DEPLOYMENT_VERSION,
        namespace,
        DEPLOYMENT_PLURAL,
        body,
        undefined,
        undefined,
        FIELD_MANAGER,
      );
    } catch (error) {
      if (!isConflict(error)) return this.failure("kubernetes_unavailable", error);
      try {
        const metadata = recordValue(body.metadata);
        await api.patchNamespacedCustomObject(
          DEPLOYMENT_GROUP,
          DEPLOYMENT_VERSION,
          namespace,
          DEPLOYMENT_PLURAL,
          request.deploymentId,
          {
            metadata: { labels: recordValue(metadata.labels) },
            spec: recordValue(body.spec),
          },
          undefined,
          FIELD_MANAGER,
          undefined,
          { headers: { "content-type": "application/merge-patch+json" } },
        );
      } catch (patchError) {
        if (isNotFound(patchError)) {
          return { status: "deleted", reason: "custom_object_not_found", url: null, metadata: { runner: "k8s" } };
        }
        return this.failure("kubernetes_unavailable", patchError);
      }
    }
    return this.read(request);
  }

  async provision(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    return this.apply(request);
  }

  async reconcile(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    return this.apply(request);
  }

  private async patchDesiredState(
    request: DeploymentRunnerRequest,
    desiredState: "stopped" | "deleting",
    resultStatus: "stopped" | "deleted",
  ): Promise<DeploymentRunnerResult> {
    const api = this.api;
    if (!api) return this.failure("kubeconfig_not_configured");
    try {
      const response = await api.patchNamespacedCustomObject(
        DEPLOYMENT_GROUP,
        DEPLOYMENT_VERSION,
        tenantNamespace(request.orgId),
        DEPLOYMENT_PLURAL,
        request.deploymentId,
        { spec: { desiredState } },
        undefined,
        FIELD_MANAGER,
        undefined,
        { headers: { "content-type": "application/merge-patch+json" } },
      );
      const object = recordValue(response.body);
      const currentURL = accessURL(object) ?? request.url;
      return {
        status: resultStatus,
        reason: desiredState === "stopped" ? "desired_state_stopped" : "desired_state_deleting",
        url: resultStatus === "deleted" ? null : currentURL,
        metadata: {
          runner: "k8s",
          desired_state: desiredState,
          retention_days: request.mode === "dedicated" ? request.pvcRetainDays : 0,
          pvc_name: stringValue(recordValue(object.status).pvcName) || undefined,
        },
      };
    } catch (error) {
      if (isNotFound(error)) {
        return { status: "deleted", reason: "custom_object_not_found", url: null, metadata: { runner: "k8s" } };
      }
      return this.failure("kubernetes_unavailable", error);
    }
  }

  async stop(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    return this.patchDesiredState(request, "stopped", "stopped");
  }

  async delete(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    return this.patchDesiredState(request, "deleting", "deleted");
  }

  async status(request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    return this.read(request);
  }
}

export function selectDeploymentRunner(env: Env): DeploymentRunner {
  if (env.DEPLOYMENT_RUNNER === "mock") {
    if (env.NODE_ENV !== "test" && env.NODE_ENV !== "development") {
      throw new Error("DEPLOYMENT_RUNNER=mock is forbidden outside test/development");
    }
    return new MockDeploymentRunner();
  }
  if (env.DEPLOYMENT_RUNNER === "k8s") return new K8sDeploymentRunner();
  if (env.NODE_ENV === "test") return new MockDeploymentRunner();
  // Production/staging fail closed until a usable kubeconfig is available.
  return new K8sDeploymentRunner();
}