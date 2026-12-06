// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { devLogin, grantWorkspaceEntitlement, headers, setupHarness, type AuthSession, type TestHarness } from "./helpers/app";

/**
 * Two-tenant adversarial matrix for the routes migrated in P0-M1.
 * Every read/write endpoint that takes a resource id must return 404 for another
 * tenant's resource (existence is never leaked); list/aggregate endpoints must only
 * return the caller's org.
 */
let harness: TestHarness;
let app: FastifyInstance;
let tenantA: AuthSession;
let tenantB: AuthSession;

const ids = {
  apiKey: "",
  workspace: "",
  provider: "",
  policy: "",
  member: "",
};

beforeAll(async () => {
  harness = await setupHarness({ MOCK_PROVISION_MS: "5" });
  app = harness.app;
  tenantA = await devLogin(app, `tenant-a-${crypto.randomUUID().slice(0, 8)}@example.com`);
  tenantB = await devLogin(app, `tenant-b-${crypto.randomUUID().slice(0, 8)}@example.com`);

  // --- tenant A creates one resource per migrated surface
  const keyResponse = await app.inject({
    method: "POST",
    url: "/api/v1/api-keys",
    headers: headers(tenantA),
    payload: { name: "A key" },
  });
  expect(keyResponse.statusCode).toBe(201);
  ids.apiKey = (keyResponse.json() as { id: string }).id;

  await grantWorkspaceEntitlement(harness.ctx, tenantA);
  const workspaceResponse = await app.inject({
    method: "POST",
    url: "/api/v1/workspaces",
    headers: headers(tenantA),
    payload: { display_name: "A workspace" },
  });
  expect([200, 202]).toContain(workspaceResponse.statusCode);
  ids.workspace = (workspaceResponse.json() as { id: string }).id;

  const providerResponse = await app.inject({
    method: "POST",
    url: "/api/v1/model-providers",
    headers: headers(tenantA),
    payload: { name: `A provider ${crypto.randomUUID().slice(0, 6)}`, kind: "openai_compatible", base_url: "https://example.com/v1", api_key: "sk-a-secret" },
  });
  expect(providerResponse.statusCode).toBe(201);
  ids.provider = (providerResponse.json() as { id: string }).id;

  const policyResponse = await app.inject({
    method: "POST",
    url: "/api/v1/model-policies",
    headers: headers(tenantA),
    payload: { name: `A policy ${crypto.randomUUID().slice(0, 6)}`, rules: [] },
  });
  expect(policyResponse.statusCode).toBe(201);
  ids.policy = (policyResponse.json() as { id: string }).id;

  const memberResponse = await app.inject({
    method: "POST",
    url: "/api/v1/organizations/current/members",
    headers: headers(tenantA),
    payload: { email: `member-a-${crypto.randomUUID().slice(0, 8)}@example.com`, role: "builder" },
  });
  expect(memberResponse.statusCode).toBe(201);
  ids.member = (memberResponse.json() as { id: string }).id;

  // Direct fixture rows for audit/usage isolation (these tables are written by background flows).
  const now = Date.now();
  harness.ctx.sqlite
    .query("INSERT INTO audit_logs (id, org_id, actor_type, action, resource_type, outcome, detail, created_at) VALUES (?, ?, 'system', 'tenant.a.secret', 'fixture', 'success', '{}', ?)")
    .run(crypto.randomUUID(), tenantA.orgId, now);
  harness.ctx.sqlite
    .query(
      `INSERT INTO usage_records (id, org_id, user_id, request_id, tokens_input, tokens_output, cost_usd, occurred_at, ingested_at)
       VALUES (?, ?, ?, ?, 11, 22, '0.5', ?, ?)`,
    )
    .run(crypto.randomUUID(), tenantA.orgId, tenantA.userId, `req-a-${crypto.randomUUID()}`, now, now);
});

afterAll(async () => {
  await harness.close();
});

function bHeaders(): Record<string, string> {
  return headers(tenantB);
}

describe("two-tenant adversarial matrix (P0-M1 migrated routes)", () => {
  test("auth/me only returns the caller's org", async () => {
    const response = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: tenantB.cookie } });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { active_org: { id: string }; orgs: Array<{ id: string }> };
    expect(body.active_org.id).toBe(tenantB.orgId);
    expect(body.orgs.map((org) => org.id)).toContain(tenantB.orgId);
    expect(body.orgs.map((org) => org.id)).not.toContain(tenantA.orgId);
  });

  test("api-keys: list excludes A and revoke of A's key is 404", async () => {
    const list = await app.inject({ method: "GET", url: "/api/v1/api-keys", headers: { cookie: tenantB.cookie } });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).not.toContain(ids.apiKey);
    const revoke = await app.inject({ method: "DELETE", url: `/api/v1/api-keys/${ids.apiKey}`, headers: bHeaders() });
    expect(revoke.statusCode).toBe(404);
  });

  test("workspaces: every id-scoped read/write is 404 for tenant B", async () => {
    const get = await app.inject({ method: "GET", url: `/api/v1/workspaces/${ids.workspace}`, headers: { cookie: tenantB.cookie } });
    expect(get.statusCode).toBe(404);
    const list = await app.inject({ method: "GET", url: "/api/v1/workspaces", headers: { cookie: tenantB.cookie } });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).not.toContain(ids.workspace);
    const patch = await app.inject({
      method: "PATCH",
      url: `/api/v1/workspaces/${ids.workspace}`,
      headers: bHeaders(),
      payload: { display_name: "hijack" },
    });
    expect(patch.statusCode).toBe(404);
    for (const action of ["start", "stop", "destroy/cancel"]) {
      const response = await app.inject({ method: "POST", url: `/api/v1/workspaces/${ids.workspace}/${action}`, headers: bHeaders() });
      expect(response.statusCode).toBe(404);
    }
    const destroy = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${ids.workspace}/destroy`,
      headers: bHeaders(),
      payload: { confirm_name: "A workspace", acknowledge_data_loss: true },
    });
    expect(destroy.statusCode).toBe(404);
    const events = await app.inject({ method: "GET", url: `/api/v1/workspaces/${ids.workspace}/events`, headers: { cookie: tenantB.cookie } });
    expect(events.statusCode).toBe(404);
  });

  test("model providers: list excludes A; PATCH/DELETE/test/sync/activate are 404", async () => {
    const list = await app.inject({ method: "GET", url: "/api/v1/model-providers", headers: { cookie: tenantB.cookie } });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).not.toContain(ids.provider);
    const patch = await app.inject({
      method: "PATCH",
      url: `/api/v1/model-providers/${ids.provider}`,
      headers: bHeaders(),
      payload: { name: "hijack" },
    });
    expect(patch.statusCode).toBe(404);
    const remove = await app.inject({ method: "DELETE", url: `/api/v1/model-providers/${ids.provider}`, headers: bHeaders() });
    expect(remove.statusCode).toBe(404);
    for (const action of ["test", "sync", "activate"]) {
      const response = await app.inject({ method: "POST", url: `/api/v1/model-providers/${ids.provider}/${action}`, headers: bHeaders() });
      expect(response.statusCode).toBe(404);
    }
  });

  test("model policies: list excludes A; GET/PUT/preview are 404", async () => {
    const list = await app.inject({ method: "GET", url: "/api/v1/model-policies", headers: { cookie: tenantB.cookie } });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).not.toContain(ids.policy);
    const get = await app.inject({ method: "GET", url: `/api/v1/model-policies/${ids.policy}`, headers: { cookie: tenantB.cookie } });
    expect(get.statusCode).toBe(404);
    const put = await app.inject({
      method: "PUT",
      url: `/api/v1/model-policies/${ids.policy}`,
      headers: bHeaders(),
      payload: { name: "hijack", rules: [] },
    });
    expect(put.statusCode).toBe(404);
    const preview = await app.inject({ method: "POST", url: `/api/v1/model-policies/${ids.policy}/preview`, headers: bHeaders() });
    expect(preview.statusCode).toBe(404);
  });

  test("m5 organizations/quotas: current org is B's; A's member is 404", async () => {
    const current = await app.inject({ method: "GET", url: "/api/v1/organizations/current", headers: { cookie: tenantB.cookie } });
    expect(current.statusCode).toBe(200);
    expect((current.json() as { organization: { id: string } }).organization.id).toBe(tenantB.orgId);
    const members = await app.inject({ method: "GET", url: "/api/v1/organizations/current/members", headers: { cookie: tenantB.cookie } });
    expect(members.statusCode).toBe(200);
    expect((members.json() as { members: Array<{ id: string }> }).members.map((member) => member.id)).not.toContain(ids.member);
    const patch = await app.inject({
      method: "PATCH",
      url: `/api/v1/organizations/current/members/${ids.member}`,
      headers: bHeaders(),
      payload: { role: "viewer" },
    });
    expect(patch.statusCode).toBe(404);
    const remove = await app.inject({ method: "DELETE", url: `/api/v1/organizations/current/members/${ids.member}`, headers: bHeaders() });
    expect(remove.statusCode).toBe(404);
    const quotas = await app.inject({ method: "GET", url: "/api/v1/organizations/current/quotas", headers: { cookie: tenantB.cookie } });
    expect(quotas.statusCode).toBe(200);
    expect((quotas.json() as { workspaces: number }).workspaces).toBe(10);
  });

  test("audit/usage only expose B's rows", async () => {
    const audit = await app.inject({ method: "GET", url: "/api/v1/audit-logs", headers: { cookie: tenantB.cookie } });
    expect(audit.statusCode).toBe(200);
    const auditActions = (audit.json() as { items: Array<{ action: string; org_id: string }> }).items;
    expect(auditActions.some((item) => item.action === "tenant.a.secret")).toBe(false);
    expect(auditActions.every((item) => item.org_id === tenantB.orgId)).toBe(true);

    const usage = await app.inject({ method: "GET", url: "/api/v1/usage", headers: { cookie: tenantB.cookie } });
    expect(usage.statusCode).toBe(200);
    const summary = (usage.json() as { summary: { requests: number; tokens: { input: number; output: number } } }).summary;
    expect(summary.requests).toBe(0);
    expect(summary.tokens.input).toBe(0);
    expect(summary.tokens.output).toBe(0);
  });

  test("backlog org routes: A's org is 404 for B", async () => {
    const get = await app.inject({ method: "GET", url: `/api/v1/orgs/${tenantA.orgId}`, headers: { cookie: tenantB.cookie } });
    expect(get.statusCode).toBe(404);
    const patch = await app.inject({
      method: "PATCH",
      url: `/api/v1/orgs/${tenantA.orgId}`,
      headers: bHeaders(),
      payload: { name: "hijack" },
    });
    expect(patch.statusCode).toBe(404);
    const own = await app.inject({ method: "GET", url: `/api/v1/orgs/${tenantB.orgId}`, headers: { cookie: tenantB.cookie } });
    expect(own.statusCode).toBe(200);
  });
});
