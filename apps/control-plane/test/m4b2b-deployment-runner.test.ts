// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { describe, expect, test } from "bun:test";
import type { CustomObjectsApi } from "@kubernetes/client-node";
import {
  K8sDeploymentRunner,
  selectDeploymentRunner,
  type DeploymentRunnerRequest,
} from "../src/deployment/runner";

const namespace = "opencode-tenant-org-m4b2";

const request: DeploymentRunnerRequest = {
  deploymentId: "deployment-m4b2b",
  orgId: "org-m4b2b-0123456789",
  teamId: "team-m4b2b",
  appId: "app-m4b2b",
  releaseId: "release-m4b2b",
  runtimeProfileId: "runtime-m4b2b",
  mode: "dedicated",
  runtime: {
    image: "registry.example/opencode-runtime:test",
    cpu: "500m",
    memory: "512Mi",
    envFromSecret: "runtime-secret",
    port: 3000,
    storageSize: "5Gi",
  },
  netpolProfile: "dedicated-default",
  pvcRetainDays: 7,
  url: null,
};

function runnerWith(api: object): K8sDeploymentRunner {
  return new K8sDeploymentRunner({ customObjectsApi: api as CustomObjectsApi });
}

function objectWith(status: Record<string, unknown>): Record<string, unknown> {
  return {
    metadata: { namespace, name: request.deploymentId },
    status,
  };
}

describe("K8sDeploymentRunner", () => {
  test("creates only an OpenCodeDeployment and reports provisioning without inventing readiness", async () => {
    let createdBody: Record<string, unknown> | undefined;
    let readCount = 0;
    const runner = runnerWith({
      createNamespacedCustomObject: async (...args: unknown[]) => {
        expect(args.slice(0, 5)).toEqual([
          "workspace.opencode.cloud",
          "v1alpha1",
          namespace,
          "opencodedeployments",
          expect.objectContaining({
            apiVersion: "workspace.opencode.cloud/v1alpha1",
            kind: "OpenCodeDeployment",
          }),
        ]);
        createdBody = args[4] as Record<string, unknown>;
        return { body: createdBody, response: {} };
      },
      getNamespacedCustomObject: async () => {
        readCount += 1;
        return { body: {}, response: {} };
      },
    });

    const result = await runner.provision(request);

    expect(result).toMatchObject({ status: "provisioning", url: null });
    expect(readCount).toBe(1);
    expect(createdBody).toMatchObject({
      metadata: {
        name: request.deploymentId,
        namespace,
        labels: {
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
        mode: "dedicated",
        runtime: request.runtime,
        retentionPolicy: { pvcRetainDays: 7 },
        netpolProfile: "dedicated-default",
        desiredState: "running",
      },
    });
    expect(JSON.stringify(createdBody)).not.toContain('"kind":"Pod"');
  });

  test.each([
    ["provisioning", undefined, undefined],
    ["running", "http://app-dedicated.opencode-tenant-org-m4b2.svc.cluster.local", "/"],
    ["stopped", undefined, undefined],
    ["failed", undefined, undefined],
  ] as const)("maps CR phase %s without claiming a completion", async (phase, accessService, accessPath) => {
    const runner = runnerWith({
      getNamespacedCustomObject: async () => ({
        body: objectWith({
          phase,
          reason: `reason-${phase}`,
          ...(accessService ? { accessService, accessPath } : {}),
        }),
        response: {},
      }),
    });

    const result = await runner.status(request);

    expect(result.status).toBe(phase);
    expect(result.reason).toBe(`reason-${phase}`);
    expect(result.url).toBe(accessService ? `${accessService}/` : null);
  });

  test("uses the gateway shared-runtime path for shared deployments", async () => {
    const runner = runnerWith({
      getNamespacedCustomObject: async () => ({
        body: objectWith({
          phase: "running",
          accessService: "http://app-gateway.opencode-gateway.svc.cluster.local:8080",
          accessPath: `/shared-runtime/${request.deploymentId}/`,
        }),
        response: {},
      }),
    });

    const result = await runner.status({ ...request, mode: "shared", netpolProfile: "shared-default" });

    expect(result).toMatchObject({
      status: "running",
      url: `http://app-gateway.opencode-gateway.svc.cluster.local:8080/shared-runtime/${request.deploymentId}/`,
    });
  });

  test("merge-patches an existing CR on create conflict", async () => {
    let patched: unknown[] | undefined;
    const runner = runnerWith({
      createNamespacedCustomObject: async () => {
        throw { statusCode: 409 };
      },
      patchNamespacedCustomObject: async (...args: unknown[]) => {
        patched = args;
        return { body: {}, response: {} };
      },
      getNamespacedCustomObject: async () => ({
        body: objectWith({ phase: "deploying", reason: "DeploymentProgressing" }),
        response: {},
      }),
    });

    const result = await runner.reconcile(request);

    expect(result.status).toBe("deploying");
    expect(patched?.slice(0, 5)).toEqual([
      "workspace.opencode.cloud",
      "v1alpha1",
      namespace,
      "opencodedeployments",
      request.deploymentId,
    ]);
    expect(patched?.[5]).toMatchObject({
      metadata: { labels: { "opendream.cloud/deployment-id": request.deploymentId } },
      spec: { desiredState: "running", retentionPolicy: { pvcRetainDays: 7 } },
    });
    expect((patched?.[9] as { headers?: Record<string, string> } | undefined)?.headers?.["content-type"])
      .toBe("application/merge-patch+json");
  });

  test("stop and delete are CR desiredState patches, never direct workload deletes", async () => {
    const patches: unknown[][] = [];
    const runner = runnerWith({
      patchNamespacedCustomObject: async (...args: unknown[]) => {
        patches.push(args);
        return {
          body: objectWith({
            phase: "running",
            accessService: "http://app-dedicated.opencode-tenant-org-m4b2.svc.cluster.local",
            accessPath: "/",
            pvcName: "app-dedicated-data",
          }),
          response: {},
        };
      },
    });

    const stopped = await runner.stop(request);
    const deleted = await runner.delete(request);

    expect(stopped).toMatchObject({
      status: "stopped",
      url: "http://app-dedicated.opencode-tenant-org-m4b2.svc.cluster.local/",
      metadata: { desired_state: "stopped", retention_days: 7 },
    });
    expect(deleted).toMatchObject({
      status: "deleted",
      url: null,
      metadata: { desired_state: "deleting", retention_days: 7, pvc_name: "app-dedicated-data" },
    });
    expect(patches.map((args) => args[5])).toEqual([
      { spec: { desiredState: "stopped" } },
      { spec: { desiredState: "deleting" } },
    ]);
    expect(patches.every((args) => args[4] === request.deploymentId)).toBe(true);
  });

  test("API failure fails closed and a missing CR stays deleted", async () => {
    const unavailable = runnerWith({
      getNamespacedCustomObject: async () => {
        throw new Error("api unavailable");
      },
    });
    const missing = runnerWith({
      getNamespacedCustomObject: async () => {
        throw { statusCode: 404 };
      },
    });

    await expect(unavailable.status(request)).resolves.toMatchObject({
      status: "failed",
      reason: "kubernetes_unavailable",
      url: null,
      metadata: { safe_failure: true, runner: "k8s" },
    });
    await expect(missing.status(request)).resolves.toMatchObject({
      status: "deleted",
      reason: "custom_object_not_found",
      url: null,
    });
  });

  test("selection defaults to mock only in tests and to fail-closed k8s elsewhere", async () => {
    const testEnv = { NODE_ENV: "test" as const } as Parameters<typeof selectDeploymentRunner>[0];
    const productionEnv = { NODE_ENV: "production" as const } as Parameters<typeof selectDeploymentRunner>[0];

    expect((await selectDeploymentRunner(testEnv).provision(request)).status).toBe("running");
    const production = await selectDeploymentRunner(productionEnv).provision(request);
    expect(production.status).toBe("failed");
    expect(["kubeconfig_not_configured", "kubernetes_unavailable"]).toContain(production.reason ?? "");
  });
});
