// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { describe, expect, test } from "bun:test";
import type { CoreV1Api, CustomObjectsApi, V1Namespace } from "@kubernetes/client-node";
import { K8sProvisioner, tenantNamespace } from "../src/provisioner/k8s";
import type { WorkspaceRuntimeSpec } from "../src/provisioner/types";

const workspace: WorkspaceRuntimeSpec = {
  id: "ws-01",
  orgId: "org-0123456789",
  ownerUserId: "user-01",
  teamId: "team-01",
  displayName: "Workspace",
  host: "ws-01.example.test",
  image: "ghcr.io/opendream/workspace:latest",
  imageDigest: `sha256:${"a".repeat(64)}`,
  cpu: "4",
  memory: "8Gi",
  pvcName: "ws-ws-01",
  pvcSize: "20Gi",
  desiredState: "running",
};

describe("K8sProvisioner tenant namespace", () => {
  test("normalizes org ids to the operator namespace naming contract", () => {
    expect(tenantNamespace(" org-0123456789 ")).toBe("opencode-tenant-org-0123");
    expect(tenantNamespace("---")).toBe("opencode-tenant-unknown");
  });

  test("creates a restricted tenant namespace before the workspace CR", async () => {
    let createdNamespace: V1Namespace | undefined;
    let workspaceCreated = false;
    const coreApi = {
      readNamespace: async () => {
        throw { statusCode: 404 };
      },
      createNamespace: async (body: V1Namespace) => {
        createdNamespace = body;
        return { body, response: {} };
      },
    } as unknown as CoreV1Api;
    const customObjectsApi = {
      createNamespacedCustomObject: async () => {
        expect(createdNamespace?.metadata?.labels?.["opendream.cloud/org-id"]).toBe(workspace.orgId);
        workspaceCreated = true;
        return { body: {} };
      },
      patchNamespacedCustomObject: async () => ({ body: {} }),
    } as unknown as CustomObjectsApi;

    await new K8sProvisioner({ coreApi, customObjectsApi }).ensure(workspace);

    expect(createdNamespace?.metadata?.name).toBe("opencode-tenant-org-0123");
    expect(createdNamespace?.metadata?.labels?.["pod-security.kubernetes.io/enforce"]).toBe("restricted");
    expect(workspaceCreated).toBe(true);
  });

  test("refuses a prefix-colliding namespace owned by another org", async () => {
    const coreApi = {
      readNamespace: async () => ({
        body: {
          metadata: {
            name: "opencode-tenant-org-0123",
            labels: { "opendream.cloud/org-id": "org-0123456789-other" },
          },
        },
        response: {},
      }),
      createNamespace: async () => {
        throw new Error("must not create a colliding namespace");
      },
    } as unknown as CoreV1Api;
    const customObjectsApi = {
      createNamespacedCustomObject: async () => ({ body: {} }),
      patchNamespacedCustomObject: async () => ({ body: {} }),
    } as unknown as CustomObjectsApi;

    await expect(new K8sProvisioner({ coreApi, customObjectsApi }).ensure(workspace)).rejects.toThrow(
      "refusing to reuse",
    );
  });

  test("rechecks ownership after a concurrent namespace create", async () => {
    let reads = 0;
    const coreApi = {
      readNamespace: async () => {
        reads += 1;
        if (reads === 1) throw { statusCode: 404 };
        return {
          body: {
            metadata: {
              name: "opencode-tenant-org-0123",
              labels: { "opendream.cloud/org-id": workspace.orgId },
            },
          },
          response: {},
        };
      },
      createNamespace: async () => {
        throw { statusCode: 409 };
      },
    } as unknown as CoreV1Api;
    const customObjectsApi = {
      createNamespacedCustomObject: async () => ({ body: {} }),
      patchNamespacedCustomObject: async () => ({ body: {} }),
    } as unknown as CustomObjectsApi;

    await new K8sProvisioner({ coreApi, customObjectsApi }).ensure(workspace);
    expect(reads).toBe(2);
  });
});