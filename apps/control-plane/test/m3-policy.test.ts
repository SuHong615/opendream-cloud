// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { devLogin, headers, setupHarness, type AuthSession, type TestHarness } from "./helpers/app";
import { loadPolicySubject, resolvePolicy, resolvePolicyForSubject } from "../src/services/policy";
import { randomId } from "../src/lib/crypto";

/**
 * P0-M3 team-scoped model policy resolution:
 *   - tenant default -> team -> role -> user layering;
 *   - deny wins over allow (even a more specific allow);
 *   - preview returns exactly what runtime resolves for the target user/team;
 *   - model providers can be bound to a team and stay hidden from other teams.
 */
let harness: TestHarness;
let app: FastifyInstance;

const email = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;

async function invite(admin: AuthSession, role: string): Promise<AuthSession> {
  const address = email(`m3p-${role}`);
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/organizations/current/members",
    headers: headers(admin),
    payload: { email: address, role },
  });
  expect(response.statusCode).toBe(201);
  return devLogin(app, address);
}

function seedModel(orgId: string, providerId: string, label: string): string {
  const id = randomId();
  const suffix = crypto.randomUUID().slice(0, 8);
  harness.ctx.sqlite
    .query(
      `INSERT INTO models (id, org_id, provider_id, provider_model_id, display_name, litellm_alias,
        context_window, max_output, capabilities, enabled, health, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, '[]', 1, 'healthy', ?)`,
    )
    .run(id, orgId, providerId, `${label}-${suffix}`, label, `alias-${label}-${suffix}`, Date.now());
  return id;
}

function seedProvider(orgId: string): string {
  const id = randomId();
  const now = Date.now();
  harness.ctx.sqlite
    .query(
      `INSERT INTO model_providers (id, org_id, name, kind, base_url, enabled, health, settings, created_at, updated_at)
       VALUES (?, ?, ?, 'custom', 'http://127.0.0.1:9/v1', 1, 'healthy', '{}', ?, ?)`,
    )
    .run(id, orgId, `provider-${crypto.randomUUID().slice(0, 8)}`, now, now);
  return id;
}

beforeAll(async () => {
  harness = await setupHarness({ MOCK_PROVISION_MS: "5" });
  app = harness.app;
});

afterAll(async () => {
  await harness.close();
});

describe("M3 model policy team scoping", () => {
  test("M3-POLICY-01 tenant/team/role/user layers, deny precedence and preview parity", async () => {
    const admin = await devLogin(app, email("policy-admin"));
    const builder = await invite(admin, "builder");
    const viewer = await invite(admin, "viewer");
    const team = (
      await app.inject({ method: "POST", url: "/api/v1/teams", headers: headers(admin), payload: { name: "Policy Team" } })
    ).json() as { id: string };
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/teams/${team.id}/members`,
          headers: headers(admin),
          payload: { user_id: builder.userId, role: "member" },
        })
      ).statusCode,
    ).toBe(201);

    const providerId = seedProvider(admin.orgId);
    const modelA = seedModel(admin.orgId, providerId, "model-a");
    const modelB = seedModel(admin.orgId, providerId, "model-b");

    const tenantPolicy = await app.inject({
      method: "POST",
      url: "/api/v1/model-policies",
      headers: headers(admin),
      payload: {
        name: "Tenant default",
        default_model_id: modelA,
        is_default: true,
        enforcement: "enforce",
        cost_budget_usd: "100",
        rules: [
          {
            effect: "deny",
            subject_type: "role",
            subject_role: "builder",
            model_id: modelB,
            priority: 10,
          },
          {
            effect: "allow",
            subject_type: "user",
            subject_id: builder.userId,
            model_id: modelB,
            priority: 1,
          },
          {
            effect: "allow",
            subject_type: "role",
            subject_role: "builder",
            model_id: null,
            limits: { rpm: 60 },
            priority: 20,
          },
        ],
      },
    });
    expect(tenantPolicy.statusCode).toBe(201);
    const tenantPolicyId = (tenantPolicy.json() as { id: string }).id;

    // team-scoped policy denies model A for its members
    const teamPolicy = await app.inject({
      method: "POST",
      url: "/api/v1/model-policies",
      headers: headers(admin),
      payload: {
        name: "Policy Team policy",
        team_id: team.id,
        enforcement: "enforce",
        cost_budget_usd: "50",
        rules: [{ effect: "deny", subject_type: "org", model_id: modelA, priority: 5 }],
      },
    });
    expect(teamPolicy.statusCode).toBe(201);
    expect((teamPolicy.json() as { is_default: boolean }).is_default).toBe(false);

    // builder: A denied by team policy, B denied by role rule even though a user allow exists
    const builderPrincipal = {
      kind: "session" as const,
      userId: builder.userId,
      orgId: builder.orgId,
      role: "builder" as const,
      scopes: ["*"],
    };
    const builderResolved = await resolvePolicy(harness.ctx.dbPort, builderPrincipal);
    expect(builderResolved.allowedModelIds.has(modelA)).toBe(false);
    expect(builderResolved.allowedModelIds.has(modelB)).toBe(false);
    expect(builderResolved.deniedModelIds.has(modelA)).toBe(true);
    expect(builderResolved.deniedModelIds.has(modelB)).toBe(true);
    expect(builderResolved.budgetUsd).toBe(50);
    expect(builderResolved.limits.rpm).toBe(60);
    expect(builderResolved.matchedScope).toBe("user");

    // viewer (not in the team, not a builder): tenant default applies, A and B both allowed
    const viewerPrincipal = {
      kind: "session" as const,
      userId: viewer.userId,
      orgId: viewer.orgId,
      role: "viewer" as const,
      scopes: ["*"],
    };
    const viewerResolved = await resolvePolicy(harness.ctx.dbPort, viewerPrincipal);
    expect(viewerResolved.allowedModelIds.has(modelA)).toBe(true);
    expect(viewerResolved.allowedModelIds.has(modelB)).toBe(true);
    expect(viewerResolved.budgetUsd).toBe(100);

    // org_admin is a team member too: A denied by the team policy, B allowed by default
    const adminPrincipal = {
      kind: "session" as const,
      userId: admin.userId,
      orgId: admin.orgId,
      role: "org_admin" as const,
      scopes: ["*"],
    };
    const adminResolved = await resolvePolicy(harness.ctx.dbPort, adminPrincipal);
    expect(adminResolved.deniedModelIds.has(modelA)).toBe(true);
    expect(adminResolved.allowedModelIds.has(modelB)).toBe(true);

    // preview for the builder must equal runtime resolution
    const preview = await app.inject({
      method: "POST",
      url: `/api/v1/model-policies/${tenantPolicyId}/preview`,
      headers: headers(admin),
      payload: { user_id: builder.userId },
    });
    expect(preview.statusCode).toBe(200);
    const previewBody = preview.json() as {
      resolved: {
        default_model_id: string | null;
        allowed_model_ids: string[];
        denied_model_ids: string[];
        budget_usd: number | null;
        limits: Record<string, number>;
        matched_scope: string | null;
        policy_ids: string[];
      };
    };
    expect(previewBody.resolved.allowed_model_ids).not.toContain(modelA);
    expect(previewBody.resolved.allowed_model_ids).not.toContain(modelB);
    expect(previewBody.resolved.denied_model_ids.sort()).toEqual([modelA, modelB].sort());
    expect(previewBody.resolved.budget_usd).toBe(50);
    expect(previewBody.resolved.limits.rpm).toBe(60);
    expect(previewBody.resolved.matched_scope).toBe("user");
    expect(previewBody.resolved.policy_ids).toContain(tenantPolicyId);
    expect(previewBody.resolved.policy_ids).toContain((teamPolicy.json() as { id: string }).id);

    // preview with a team filter follows the same resolver
    const teamPreview = await app.inject({
      method: "POST",
      url: `/api/v1/model-policies/${tenantPolicyId}/preview`,
      headers: headers(admin),
      payload: { team_id: team.id },
    });
    const teamPreviewBody = teamPreview.json() as { resolved: { denied_model_ids: string[]; budget_usd: number | null } };
    expect(teamPreviewBody.resolved.denied_model_ids).toContain(modelA);
    expect(teamPreviewBody.resolved.budget_usd).toBe(50);

    // direct subject API (used by preview) matches runtime too
    const subject = await loadPolicySubject(harness.ctx.dbPort, builder.orgId, builder.userId, "builder");
    const direct = await resolvePolicyForSubject(harness.ctx.dbPort, subject);
    expect([...direct.allowedModelIds]).toEqual([...builderResolved.allowedModelIds]);
  });

  test("M3-POLICY-02 unknown preview user/team is 404", async () => {
    const admin = await devLogin(app, email("policy-404"));
    const providerId = seedProvider(admin.orgId);
    const model = seedModel(admin.orgId, providerId, "policy-404-model");
    const policy = await app.inject({
      method: "POST",
      url: "/api/v1/model-policies",
      headers: headers(admin),
      payload: { name: "p404", default_model_id: model, is_default: true, rules: [] },
    });
    const policyId = (policy.json() as { id: string }).id;
    const unknownUser = await app.inject({
      method: "POST",
      url: `/api/v1/model-policies/${policyId}/preview`,
      headers: headers(admin),
      payload: { user_id: crypto.randomUUID() },
    });
    expect(unknownUser.statusCode).toBe(404);
    const unknownTeam = await app.inject({
      method: "POST",
      url: `/api/v1/model-policies/${policyId}/preview`,
      headers: headers(admin),
      payload: { team_id: crypto.randomUUID() },
    });
    expect(unknownTeam.statusCode).toBe(404);
  });

  test("M3-PROVIDER-01 team-bound provider is visible only to its team", async () => {
    const admin = await devLogin(app, email("provider-team-admin"));
    const teammate = await invite(admin, "builder");
    const outsider = await invite(admin, "builder");
    const team = (
      await app.inject({ method: "POST", url: "/api/v1/teams", headers: headers(admin), payload: { name: "Provider Team" } })
    ).json() as { id: string };
    await app.inject({
      method: "POST",
      url: `/api/v1/teams/${team.id}/members`,
      headers: headers(admin),
      payload: { user_id: teammate.userId, role: "member" },
    });
    const name = `team-provider-${crypto.randomUUID().slice(0, 8)}`;
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/model-providers",
      headers: headers(admin),
      payload: { name, kind: "custom", base_url: "http://127.0.0.1:9/v1", team_id: team.id },
    });
    expect(created.statusCode).toBe(201);
    expect((created.json() as { visibility: string; team_id: string }).visibility).toBe("team");
    expect((created.json() as { team_id: string }).team_id).toBe(team.id);

    const listFor = async (session: AuthSession) => {
      const response = await app.inject({ method: "GET", url: "/api/v1/model-providers", headers: { cookie: session.cookie } });
      return (response.json() as { items: Array<{ name: string }> }).items.map((item) => item.name);
    };
    expect(await listFor(teammate)).toContain(name);
    expect(await listFor(outsider)).not.toContain(name);
    expect(await listFor(admin)).toContain(name);
  });
});
