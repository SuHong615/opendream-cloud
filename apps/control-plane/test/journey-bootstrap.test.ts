// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { devLogin, headers, setupHarness, type AuthSession, type TestHarness } from "./helpers/app";

let harness: TestHarness;
let app: FastifyInstance;

beforeAll(async () => {
  harness = await setupHarness({ MOCK_PROVISION_MS: "5" });
  app = harness.app;
});

afterAll(async () => {
  await harness.close();
});

const email = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;

interface ErrorBody {
  error: { code: string; reason?: string };
}

async function inviteBuilder(admin: AuthSession): Promise<AuthSession> {
  const builderEmail = email("journey-builder");
  const invited = await app.inject({
    method: "POST",
    url: "/api/v1/organizations/current/members",
    headers: headers(admin),
    payload: { email: builderEmail, role: "builder" },
  });
  expect(invited.statusCode).toBe(201);
  return devLogin(app, builderEmail);
}

describe("workspace bootstrap journey", () => {
  test("dev-login to ensure currently requires an entitlement", async () => {
    const session = await devLogin(app, email("journey-solo"));
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces/me/ensure",
      headers: headers(session),
    });

    // Record today's behavior explicitly. The solo-org bootstrap product semantics are
    // pending the owner's item 11 decision; this assertion is not a claim that 403 is final.
    // 产品语义待 owner 决策（item 11）.
    expect(response.statusCode).toBe(403);
    expect((response.json() as ErrorBody).error.reason).toBe("entitlement_required");
  });

  test("enterprise two-person entitlement journey reaches ensure with a team", async () => {
    const admin = await devLogin(app, email("journey-admin"));
    const builder = await inviteBuilder(admin);

    const applied = await app.inject({
      method: "POST",
      url: "/api/v1/workspace-entitlements",
      headers: headers(builder),
      payload: {},
    });
    expect(applied.statusCode).toBe(201);
    const entitlement = applied.json() as { id: string };

    const approved = await app.inject({
      method: "POST",
      url: `/api/v1/workspace-entitlements/${entitlement.id}/approve`,
      headers: headers(admin),
      payload: {},
    });
    expect(approved.statusCode).toBe(200);

    const ensured = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces/me/ensure",
      headers: headers(builder),
    });
    expect([200, 202]).toContain(ensured.statusCode);
    const workspace = ensured.json() as { id: string; team_id: string | null };
    expect(workspace.id).toBeString();
    expect(workspace.team_id).toBeString();
    expect(workspace.team_id?.length ?? 0).toBeGreaterThan(0);
  });

  test.skip("single-admin org bootstrap remains pending item 11", async () => {
    // Intentionally skipped: whether a one-person organization should need a second approver,
    // auto-approve, or use a tenant bootstrap entitlement depends on the owner's item 11 decision.
    // 产品语义待 owner 决策（item 11）.
    const admin = await devLogin(app, email("journey-single-admin"));
    await app.inject({
      method: "POST",
      url: "/api/v1/workspaces/me/ensure",
      headers: headers(admin),
    });
  });
});