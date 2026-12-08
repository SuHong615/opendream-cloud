// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { Env } from "../env";

export type RunnerDeploymentStatus =
  | "queued"
  | "provisioning"
  | "deploying"
  | "running"
  | "degraded"
  | "stopped"
  | "failed"
  | "deleted";

export interface DeploymentRunnerRequest {
  deploymentId: string;
  orgId: string;
  teamId: string;
  appId: string;
  releaseId: string;
  runtimeProfileId: string;
  mode: "shared" | "dedicated";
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

/**
 * M4b2b implements this class against Kubernetes. Until then every mutating operation
 * fails closed; it must never report a deployment as running without an execution backend.
 */
export class K8sDeploymentRunner implements DeploymentRunner {
  constructor(private readonly reason = "k8s_deployment_runner_not_implemented") {}

  private failed(): DeploymentRunnerResult {
    return {
      status: "failed",
      reason: this.reason,
      metadata: { safe_failure: true, runner: "k8s" },
    };
  }

  async provision(_request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    return this.failed();
  }

  async reconcile(_request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    return this.failed();
  }

  async stop(_request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    return this.failed();
  }

  async delete(_request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    return this.failed();
  }

  async status(_request: DeploymentRunnerRequest): Promise<DeploymentRunnerResult> {
    return this.failed();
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
  return new K8sDeploymentRunner("deployment_runner_not_configured");
}
