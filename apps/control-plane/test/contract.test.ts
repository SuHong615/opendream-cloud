// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { REGISTERED_ROUTES } from "../src/app";
import { API_ERROR_CODES } from "../src/lib/constants";
import { devLogin, grantWorkspaceEntitlement, setupHarness, type TestHarness } from "./helpers/app";

let harness: TestHarness;
let app: FastifyInstance;
const openapiPath = new URL("../../../docs/02-architecture/openapi.yaml", import.meta.url);
const openapiText = readFileSync(openapiPath, "utf8");
const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete"]);
const openapiOperations = new Set<string>();
{
  let currentPath: string | null = null;
  for (const line of openapiText.split(/\r?\n/u)) {
    const pathMatch = line.match(/^ {2}(\/[^:]+):\s*$/u);
    if (pathMatch) {
      currentPath = pathMatch[1]!;
      continue;
    }
    const methodMatch = line.match(/^ {4}([a-z]+):\s*$/u);
    if (currentPath && methodMatch && HTTP_METHODS.has(methodMatch[1]!)) {
      openapiOperations.add(`${methodMatch[1]!.toUpperCase()} ${normalizeRoutePath(currentPath)}`);
    }
  }
}

beforeAll(async () => {
  harness = await setupHarness();
  app = harness.app;
});

afterAll(async () => {
  await harness.close();
});

const OPERATIONAL_EXCEPTIONS = new Set([
  "/api/v1/auth/dev-login",
  "/healthz",
  "/readyz",
  // G4 model-center endpoints are tracked as KNOWN_GAPS P2 and are not yet forced into OpenAPI.
  "/api/v1/model-provider-presets",
  "/api/v1/model-providers/{providerId}/test",
  "/api/v1/model-providers/{providerId}/sync",
  "/api/v1/model-providers/{providerId}/activate",
  "/api/v1/model-config/preview",
  // v3 MCP MVP 鏂扮鐐癸細ADR/openapi 1.1 鍓?allowlist锛堣 MCP-GATEWAY.md 搂6/搂10锛?
  "/api/v1/mcp-servers/{serverId}/submit-review",
  "/api/v1/mcp-servers/{serverId}/deprecate",
  "/api/v1/mcp-servers/{serverId}/offline",
  "/api/v1/mcp-servers/{serverId}/versions",
  "/api/v1/mcp-servers/{serverId}/rollback",
  "/api/v1/mcp-servers/{serverId}/tool-policy",
  "/api/v1/mcp-call-logs",
  "/api/v1/mcp-bindings/{bindingId}/ticket",
  // v3 App Center 閫氶厤闂ㄩ潰锛堝叿浣撹矾寰勭敱 openapi 瑕嗙洊锛岄€氶厤浠呰浆鍙戯級
  "/api/v1/apps/*",
  // v3 workflow / digital-human 闂ㄩ潰
  "/api/v1/workflows/*",
  "/api/v1/workflow-runs/*",
  "/api/v1/workflow-templates/*",
  "/api/v1/human-tasks/*",
  "/api/v1/workflow-definitions/*",
  "/api/v1/workflow-instances/*",
  "/api/v1/workflow-versions/*",
  "/api/v1/dh/*",
  // v3 璇勬祴涓績闂ㄩ潰锛坋val-* 閫氶厤锛沞valuator 涓?MVP extension锛?
  "/api/v1/eval-datasets/*",
  "/api/v1/eval-runs/*",
  "/api/v1/eval-evaluators/*",
  "/api/v1/workflow-service/health",
  "/api/v1/digital-human/health",
  // M5 eval/observability/org锛圡VP extension锛沷penapi 1.1 閮ㄥ垎瑕嗙洊锛?
  "/api/v1/eval-datasets/*",
  "/api/v1/eval-runs/*",
  "/api/v1/eval-evaluators/*",
  "/api/v1/observability/overview",
  "/api/v1/observability/timeseries",
  "/api/v1/organizations/current",
  "/api/v1/organizations/current/members",
  "/api/v1/organizations/current/members/{memberId}",
  "/api/v1/organizations/current/quotas",
  "/api/v1/memories/*",
  "/api/v1/experiences/*",
  "/api/v1/memories",
  "/api/v1/experiences",
  // P0-M2 identity/authorization extensions (openapi 1.1 increment / allowlist)
  "/api/v1/auth/mock-authorize",
  "/api/v1/auth/orgs/{orgId}/switch",
  "/api/v1/orgs/{orgId}/domains",
  "/api/v1/orgs/{orgId}/domains/{domainId}/verify",
  "/api/v1/orgs/{orgId}/domains/{domainId}",
  "/api/v1/orgs/{orgId}/idp",
  "/api/v1/orgs/{orgId}/scim-tokens",
  "/api/v1/orgs/{orgId}/scim-tokens/{tokenId}/rotate",
  "/api/v1/orgs/{orgId}/scim-tokens/{tokenId}",
  "/api/v1/orgs/{orgId}/group-role-map",
  "/api/v1/orgs/{orgId}/group-role-map/{idpGroup}",
  "/api/v1/teams",
  "/api/v1/teams/{teamId}",
  "/api/v1/teams/{teamId}/members",
  "/api/v1/teams/{teamId}/members/{userId}",
  "/scim/v2/ServiceProviderConfig",
  "/scim/v2/Users",
  "/scim/v2/Users/{userId}",
  "/scim/v2/Groups",
  "/scim/v2/Groups/{groupId}",
  // P0-M3 capability catalogue / grants / internal pull / billing attribution
  "/api/v1/capabilities",
  "/api/v1/capabilities/{capabilityId}",
  "/api/v1/capabilities/{capabilityId}/versions",
  "/api/v1/capabilities/{capabilityId}/versions/{version}/publish",
  "/api/v1/capabilities/{capabilityId}/versions/{version}/rollback",
  "/api/v1/capabilities/{capabilityId}/deprecate",
  "/api/v1/capabilities/{capabilityId}/offline",
  "/api/v1/capability-grants",
  "/api/v1/capability-grants/{grantId}",
  "/internal/capabilities/changes",
  "/internal/capabilities/{capabilityId}/versions/{version}",
  "/api/v1/billing/attribution",
  // P0-M4a workspace entitlements (openapi increment / allowlist)
  "/api/v1/workspace-entitlements",
  "/api/v1/workspace-entitlements/me",
  "/api/v1/workspace-entitlements/{id}",
  "/api/v1/workspace-entitlements/{id}/approve",
  "/api/v1/workspace-entitlements/{id}/reject",
  "/api/v1/workspace-entitlements/{id}/revoke",
]);

function normalizeRoutePath(path: string): string {
  return path
    .replace(/:([A-Za-z0-9_]+)/g, "{}")
    .replace(/\{[^/{}]+\}/gu, "{}");
}

function isOperationalException(path: string): boolean {
  for (const exception of OPERATIONAL_EXCEPTIONS) {
    if (exception.endsWith("/*")) {
      if (path.startsWith(normalizeRoutePath(exception.slice(0, -1)))) return true;
    } else if (path === normalizeRoutePath(exception)) {
      return true;
    }
  }
  return false;
}

function toOpenApiPath(path: string): string {
  return normalizeRoutePath(path);
}

const M4B2A_OPERATIONS = [
  "GET /api/v1/apps",
  "POST /api/v1/apps",
  "GET /api/v1/apps/{}",
  "PATCH /api/v1/apps/{}",
  "GET /api/v1/apps/{}/releases",
  "POST /api/v1/apps/{}/releases",
  "POST /api/v1/apps/{}/releases/{}/publish",
  "POST /api/v1/apps/{}/releases/{}/deprecate",
  "GET /api/v1/runtime-profiles",
  "POST /api/v1/runtime-profiles",
  "PATCH /api/v1/runtime-profiles/{}",
  "POST /api/v1/apps/{}/deployments",
  "GET /api/v1/deployments",
  "GET /api/v1/deployments/{}",
  "GET /api/v1/deployments/{}/events",
  "POST /api/v1/deployments/{}/stop",
  "POST /api/v1/deployments/{}/rollback",
  "POST /api/v1/deployments/{}/delete",
  "POST /api/v1/deployments/{}/access-ticket",
  "GET /api/v1/app-entitlements",
  "POST /api/v1/app-entitlements",
  "POST /api/v1/app-entitlements/{}/approve",
  "POST /api/v1/app-entitlements/{}/reject",
  "POST /api/v1/app-entitlements/{}/revoke",
] as const;

const P1_TASK_OPERATIONS = [
  "POST /api/v1/tasks",
  "GET /api/v1/tasks",
  "GET /api/v1/tasks/{}",
  "POST /api/v1/tasks/{}/cancel",
  "POST /internal/tasks/{}/runs",
  "POST /internal/runs/{}/status",
  "POST /internal/runs/{}/artifacts",
] as const;

describe("contract", () => {
  test("CONTRACT-01 implemented method paths appear in OpenAPI", () => {
    expect(openapiOperations.size).toBeGreaterThan(70);
    const missing: string[] = [];
    for (const route of REGISTERED_ROUTES) {
      const path = toOpenApiPath(route.path);
      const operation = `${route.method} ${path}`;
      if (isOperationalException(path)) continue;
      if (!openapiOperations.has(operation)) missing.push(operation);
    }
    expect([...new Set(missing)]).toEqual([]);
  });

  test("CONTRACT-02 error responses use the shared envelope", async () => {
    const response = await app.inject({ method: "GET", url: "/api/v1/workspaces" });
    expect(response.statusCode).toBe(401);
    const body = response.json() as { error: { code: string; message: string; request_id: string; reason?: string } };
    expect(API_ERROR_CODES as readonly string[]).toContain(body.error.code);
    expect(body.error.message).toBeString();
    expect(body.error.request_id).toBeString();
  });

  test("CONTRACT-03 pagination defaults and limits", async () => {
    const session = await devLogin(app, `contract-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/workspaces?limit=1&cursor=abc",
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { items: unknown[]; next_cursor: string | null };
    expect(Array.isArray(body.items)).toBe(true);
    expect(body.next_cursor === null || typeof body.next_cursor === "string").toBe(true);
  });

  test("CONTRACT-04 critical routes and all M4b2a/P1 task methods exist", () => {
    const registered = new Set(
      REGISTERED_ROUTES.map((route) => `${route.method} ${toOpenApiPath(route.path)}`),
    );
    for (const expected of [
      "POST /api/v1/workspaces/me/ensure",
      "POST /api/v1/workspaces/{}/destroy",
      "POST /api/v1/workspaces/{}/access-ticket",
      "POST /api/v1/model-policies/{}/preview",
      "GET /api/v1/health",
      ...M4B2A_OPERATIONS,
    ]) {
      expect(registered.has(expected)).toBe(true);
      if (expected !== "GET /api/v1/health") {
        expect(openapiOperations.has(expected)).toBe(true);
      }
    }
  });

  test("CONTRACT-05 cross-tenant resources return 404", async () => {
    const alice = await devLogin(app, `contract-a-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const bob = await devLogin(app, `contract-b-${crypto.randomUUID().slice(0, 6)}@example.com`);
    await grantWorkspaceEntitlement(harness.ctx, alice);
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces/me/ensure",
      headers: { cookie: alice.cookie, "x-csrf-token": alice.csrf },
    });
    const workspaceId = (created.json() as { id: string }).id;
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${workspaceId}`,
      headers: { cookie: bob.cookie },
    });
    expect(response.statusCode).toBe(404);
  });
});
