// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
/**
 * P0-M2.5 console acceptance E2E.
 *
 * The suite is browser-level and intercepts control-plane HTTP at the page
 * boundary so it can prove console behavior (identity source, auth states,
 * production failure handling, six-role UI and SCIM secrecy) without hiding
 * backend failures behind client mocks. The backend Team ACL/audit matrix is
 * covered by control-plane/test/p0-m25-acl.test.ts.
 *
 * Run against a production console build:
 *   E2E_READY=1 E2E_BASE_URL=http://localhost:3000 PLAYWRIGHT_CHANNEL=chrome \
 *     bunx playwright test -c tests/e2e p0-m25-console.spec.ts
 */
import { test, expect, type Page, type Route } from "@playwright/test";
import { staticPermissionsForRole } from "@opendream-cloud/shared/permissions";

const READY = process.env.E2E_READY === "1";
const SKIP = "需 production console（E2E_READY=1）";

const ROLES = ["org_admin", "team_admin", "builder", "operator", "viewer", "auditor"] as const;

function org(id: string, name: string, role: string, plan: string) {
  return { id, name, slug: id, role, plan };
}

function me(activeRole = "org_admin", activeOrgId = "org-a") {
  const orgs = [
    org("org-a", "验收组织 A", activeRole, "验收套餐 A"),
    org("org-b", "验收组织 B", "viewer", "验收套餐 B"),
  ];
  const active = orgs.find((item) => item.id === activeOrgId)!;
  // Keep the browser fixture on the same permission catalogue as the server;
  // hand-maintained role lists drift and produce false navigation failures.
  const permissions = staticPermissionsForRole(activeRole);
  return {
    user: {
      id: "user-acceptance",
      email: "acceptance.user@example.test",
      display_name: "验收用户",
      status: "active",
    },
    orgs,
    active_org: active,
    permissions,
    roles_allowed: [...ROLES],
    active_role: activeRole,
    entitlements: { max_workspaces: 10, default_model: "acceptance-model" },
  };
}

function errorBody(status: number, message: string, reason = "acceptance_error") {
  return {
    error: {
      code: status === 401 ? "unauthorized" : status === 403 ? "forbidden" : "unavailable",
      reason,
      message,
      request_id: `req_m25_${status}`,
    },
  };
}

async function json(route: Route, status: number, body: unknown) {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function installBaseApis(page: Page, getMe: () => unknown) {
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();
    if (path === "/api/v1/me") return json(route, 200, getMe());
    if (path === "/api/v1/auth/csrf") return json(route, 200, { csrf_token: "csrf-acceptance" });
    if (path === "/api/v1/workspaces" && method === "GET") {
      return json(route, 200, { items: [], next_cursor: null });
    }
    return json(route, 404, errorBody(404, "not found in acceptance fixture", "fixture_not_found"));
  });
}

function assertNoLegacyIdentity(text: string) {
  expect(text).not.toContain("李雷");
  expect(text).not.toContain("星云科技");
  expect(text).not.toContain("开发者");
  expect(text).not.toContain("企业版");
}

test.describe("P0-M2.5 console acceptance", () => {
  test.beforeEach(() => test.skip(!READY, SKIP));

  test("A1 identity comes only from /me and navigation follows v3.1 permission groups", async ({ page }) => {
    await installBaseApis(page, () => me());
    await page.goto("/workspaces");

    await expect(page.getByTestId("workspaces-page")).toBeVisible();
    await expect(page.getByTestId("user-name")).toHaveText("验收用户");
    await expect(page.getByTestId("org-name")).toHaveText("验收组织 A");
    await expect(page.getByTestId("active-role")).toHaveText("组织管理员");
    await expect(page.getByTestId("active-plan")).toHaveText("验收套餐 A");

    for (const path of ["apps", "employees", "legions", "workspaces", "models", "skills", "mcp", "files", "org", "audit", "onboarding", "deployments"]) {
      await expect(page.getByTestId(`nav-${path}`)).toBeVisible();
    }
    for (const group of ["work", "studio", "library", "admin"]) {
      await expect(page.getByTestId(`nav-group-${group}`)).toBeVisible();
    }
    await expect(page.getByTestId("nav-workflows")).toHaveCount(0);
    assertNoLegacyIdentity(await page.locator("body").innerText());
  });

  test("A1 401 redirects to login without a demo identity", async ({ page }) => {
    await page.route("**/api/v1/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/v1/auth/config") return json(route, 200, { dev_login: false });
      if (path === "/api/v1/me") return json(route, 401, errorBody(401, "login required"));
      return json(route, 404, errorBody(404, "fixture not found"));
    });

    await page.goto("/workspaces");
    await page.waitForURL(/\/login(?:\?|$)/, { timeout: 20_000 });
    await expect(page.getByTestId("login-form")).toBeVisible();
    await expect(page.getByTestId("login-email")).toHaveCount(0);
    await expect(page.getByTestId("login-demo-link")).toHaveCount(0);
    assertNoLegacyIdentity(await page.locator("body").innerText());
  });

  test("A1 403 renders the forbidden page and never falls back to sample identity", async ({ page }) => {
    await page.route("**/api/v1/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/v1/me") return json(route, 403, errorBody(403, "no organization access"));
      return json(route, 404, errorBody(404, "fixture not found"));
    });

    await page.goto("/workspaces");
    await expect(page.getByTestId("shell-forbidden")).toBeVisible();
    await expect(page.getByText("无权访问控制台")).toBeVisible();
    assertNoLegacyIdentity(await page.locator("body").innerText());
  });

  test("A1 network failure is retryable and recovers without a sample identity", async ({ page }) => {
    let attempts = 0;
    await page.route("**/api/v1/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/v1/me") {
        attempts += 1;
        if (attempts === 1) return route.abort("internetdisconnected");
        return json(route, 200, me());
      }
      if (path === "/api/v1/workspaces") return json(route, 200, { items: [], next_cursor: null });
      return json(route, 404, errorBody(404, "fixture not found"));
    });

    await page.goto("/workspaces");
    await expect(page.getByTestId("shell-error")).toBeVisible();
    await expect(page.getByTestId("shell-error-state")).toContainText("无法连接控制面服务");
    assertNoLegacyIdentity(await page.locator("body").innerText());

    await page.getByTestId("retry-button").click();
    await expect(page.getByTestId("workspaces-page")).toBeVisible();
    await expect(page.getByTestId("user-name")).toHaveText("验收用户");
    expect(attempts).toBeGreaterThanOrEqual(2);
  });

  test("A1 organization switcher calls the real switch contract and reloads /me", async ({ page }) => {
    let activeOrgId = "org-a";
    let switchCalls = 0;
    await page.route("**/api/v1/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === "/api/v1/me") return json(route, 200, me(activeOrgId === "org-a" ? "org_admin" : "viewer", activeOrgId));
      if (path === "/api/v1/workspaces") return json(route, 200, { items: [], next_cursor: null });
      if (path === "/api/v1/auth/csrf") return json(route, 200, { csrf_token: "csrf-acceptance" });
      if (path === "/api/v1/auth/orgs/org-b/switch" && request.method() === "POST") {
        switchCalls += 1;
        activeOrgId = "org-b";
        return json(route, 200, {
          session: { user_id: "user-acceptance", org_id: "org-b", expires_at: new Date(Date.now() + 60_000).toISOString() },
          org: org("org-b", "验收组织 B", "viewer", "验收套餐 B"),
          csrf_token: "csrf-after-switch",
        });
      }
      return json(route, 404, errorBody(404, "fixture not found"));
    });

    await page.goto("/workspaces");
    await expect(page.getByTestId("organization-switcher")).toBeVisible();
    await page.getByTestId("organization-switcher").selectOption("org-b");
    await expect(page.getByTestId("org-name")).toHaveText("验收组织 B");
    await expect(page.getByTestId("active-plan")).toHaveText("验收套餐 B");
    expect(switchCalls).toBe(1);
  });

  test("E3 production disconnect shows an error and never renders DEV mock data", async ({ page }) => {
    await page.route("**/api/v1/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/v1/me") return json(route, 200, me());
      if (path === "/api/v1/workspaces") return json(route, 503, errorBody(503, "control plane unavailable", "proxy_unavailable"));
      return json(route, 404, errorBody(404, "fixture not found"));
    });

    await page.goto("/workspaces");
    await expect(page.getByTestId("workspaces-page")).toBeVisible();
    await expect(page.getByTestId("error-state")).toContainText("control plane unavailable");
    await expect(page.getByTestId("demo-banner")).toHaveCount(0);
    await expect(page.getByText("数据分析")).toHaveCount(0);
    await expect(page.getByText(/DEV/)).toHaveCount(0);
  });

  test("legacy v1 descendants remain frozen without mounting writes or mock data", async ({ page }) => {
    const apiPaths: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith("/api/v1/")) apiPaths.push(path);
    });
    await installBaseApis(page, () => me());
    await page.goto("/apps/legacy");

    await expect(page.getByTestId("p0-frozen-route")).toBeVisible();
    await expect(page.getByText("该模块暂未开放")).toBeVisible();
    await expect(page.getByRole("button", { name: /创建/ })).toHaveCount(0);
    expect(apiPaths.some((path) => path.startsWith("/api/v1/apps"))).toBe(false);
  });

  test("organization invitation defaults to viewer and success explicitly sends no password", async ({ page }) => {
    let inviteBody: Record<string, unknown> | null = null;
    await page.route("**/api/v1/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === "/api/v1/me") return json(route, 200, me());
      if (path === "/api/v1/auth/csrf") return json(route, 200, { csrf_token: "csrf-acceptance" });
      if (path === "/api/v1/organizations/current/members" && request.method() === "GET") {
        return json(route, 200, { items: [] });
      }
      if (path === "/api/v1/organizations/current/members" && request.method() === "POST") {
        inviteBody = request.postDataJSON() as Record<string, unknown>;
        return json(route, 201, {
          id: "member-new",
          member_id: "member-new",
          email: inviteBody.email,
          role: inviteBody.role,
          status: "provisioning",
          created_at: new Date().toISOString(),
        });
      }
      if (path === "/api/v1/teams") return json(route, 200, { items: [], next_cursor: null });
      if (path === "/api/v1/organizations/current/quotas") return json(route, 200, { workspaces: 10, members: 20, budget_usd: 100, mcp_servers: 5 });
      return json(route, 404, errorBody(404, "fixture not found"));
    });

    await page.goto("/org");
    await expect(page.getByTestId("org-page")).toBeVisible();
    await page.getByTestId("org-invite-open").click();
    await expect(page.getByTestId("org-invite-role")).toHaveValue("viewer");
    await page.getByTestId("org-invite-email").fill("new.member@example.test");
    await page.getByTestId("org-invite-submit").click();

    await expect(page.getByTestId("toast").filter({ hasText: "系统不会发送密码" })).toBeVisible();
    expect(inviteBody).toMatchObject({ email: "new.member@example.test", role: "viewer" });
  });

  test("organization invitation surfaces a 400 without closing the form", async ({ page }) => {
    await page.route("**/api/v1/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === "/api/v1/me") return json(route, 200, me());
      if (path === "/api/v1/auth/csrf") return json(route, 200, { csrf_token: "csrf-acceptance" });
      if (path === "/api/v1/organizations/current/members" && request.method() === "GET") return json(route, 200, { items: [] });
      if (path === "/api/v1/organizations/current/members" && request.method() === "POST") {
        return json(route, 400, errorBody(400, "invalid invited role", "invalid_role"));
      }
      if (path === "/api/v1/teams") return json(route, 200, { items: [], next_cursor: null });
      if (path === "/api/v1/organizations/current/quotas") return json(route, 200, { workspaces: 10, members: 20, budget_usd: 100, mcp_servers: 5 });
      return json(route, 404, errorBody(404, "fixture not found"));
    });

    await page.goto("/org");
    await expect(page.getByTestId("org-page")).toBeVisible();
    await page.getByTestId("org-invite-open").click();
    await page.getByTestId("org-invite-email").fill("bad.member@example.test");
    await page.getByTestId("org-invite-submit").click();

    await expect(page.getByTestId("org-invite-dialog")).toBeVisible();
    await expect(page.getByTestId("org-invite-error")).toContainText("invalid invited role");
  });

  test("organization role change has a success path and a visible 400 path", async ({ page }) => {
    let rejectPatch = false;
    await page.route("**/api/v1/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === "/api/v1/me") return json(route, 200, me());
      if (path === "/api/v1/auth/csrf") return json(route, 200, { csrf_token: "csrf-acceptance" });
      if (path === "/api/v1/organizations/current/members" && request.method() === "GET") {
        return json(route, 200, {
          items: [{ id: "member-1", member_id: "member-1", email: "member.one@example.test", display_name: "成员一", role: "viewer", status: "active" }],
        });
      }
      if (path === "/api/v1/organizations/current/members/member-1" && request.method() === "PATCH") {
        if (rejectPatch) return json(route, 400, errorBody(400, "role assignment rejected", "invalid_role"));
        const body = request.postDataJSON() as { role: string };
        return json(route, 200, { id: "member-1", member_id: "member-1", email: "member.one@example.test", display_name: "成员一", role: body.role, status: "active" });
      }
      if (path === "/api/v1/teams") return json(route, 200, { items: [{ id: "team-a", slug: "team-a", name: "验收团队 A", description: null, is_default: true, member_count: 1, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }], next_cursor: null });
      if (path === "/api/v1/teams/team-a/members") return json(route, 200, { items: [{ team_id: "team-a", user_id: "member-1", role: "member", email: "member.one@example.test", display_name: "成员一", created_at: new Date().toISOString() }], next_cursor: null });
      if (path === "/api/v1/organizations/current/quotas") return json(route, 200, { workspaces: 10, members: 20, budget_usd: 100, mcp_servers: 5 });
      return json(route, 404, errorBody(404, "fixture not found"));
    });

    await page.goto("/org");
    await expect(page.getByTestId("org-team-team-a")).toBeVisible();
    await page.getByTestId("org-role-member-1").selectOption("operator");
    await expect(page.getByTestId("toast").filter({ hasText: "角色已更新为运维" })).toBeVisible();

    rejectPatch = true;
    await page.getByTestId("org-role-member-1").selectOption("auditor");
    await expect(page.getByTestId("toast").filter({ hasText: "role assignment rejected" })).toBeVisible();
  });

  test("B2 SCIM plaintext is shown once, list metadata is stripped, and revoke is actionable", async ({ page }) => {
    const plaintext = "scim_once_secret_123456789";
    const listLeak = "list_plaintext_must_not_render";
    const hashLeak = "token_hash_must_not_render";
    let revoked = false;
    await page.route("**/api/v1/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === "/api/v1/me") return json(route, 200, me());
      if (path === "/api/v1/auth/csrf") return json(route, 200, { csrf_token: "csrf-acceptance" });
      if (path === "/api/v1/orgs/org-a/idp") return json(route, 200, { idp: null });
      if (path === "/api/v1/orgs/org-a/domains") return json(route, 200, { items: [] });
      if (path === "/api/v1/orgs/org-a/scim-tokens" && request.method() === "GET") {
        return json(route, 200, {
          items: [{
            id: "tok-existing",
            label: "Existing integration",
            prefix: "scim_old_",
            created_at: new Date().toISOString(),
            revoked_at: revoked ? new Date().toISOString() : null,
            plaintext: listLeak,
            token_hash: hashLeak,
          }],
        });
      }
      if (path === "/api/v1/orgs/org-a/scim-tokens" && request.method() === "POST") {
        return json(route, 201, {
          id: "tok-created",
          label: "Acceptance",
          prefix: "scim_once_",
          created_at: new Date().toISOString(),
          revoked_at: null,
          plaintext,
          warning: "请立即保存，此后无法再次获取明文。",
        });
      }
      if (path === "/api/v1/orgs/org-a/scim-tokens/tok-existing" && request.method() === "DELETE") {
        revoked = true;
        return route.fulfill({ status: 204 });
      }
      return json(route, 404, errorBody(404, "fixture not found"));
    });

    await page.goto("/org/identity");
    await expect(page.getByTestId("identity-page")).toBeVisible();
    await expect(page.getByTestId("scim-prefix-tok-existing")).toContainText("scim_old_");
    let text = await page.locator("body").innerText();
    expect(text).not.toContain(listLeak);
    expect(text).not.toContain(hashLeak);

    await page.getByTestId("scim-create-open").click();
    await page.getByTestId("scim-label").fill("Acceptance");
    await page.getByTestId("scim-create-submit").click();
    await expect(page.getByTestId("scim-plaintext-value")).toHaveText(plaintext);
    await page.getByTestId("scim-plaintext-close").click();
    await expect(page.getByTestId("scim-plaintext")).toHaveCount(0);
    text = await page.locator("body").innerText();
    expect(text).not.toContain(plaintext);

    await page.getByTestId("scim-revoke-tok-existing").click();
    await expect(page.getByTestId("toast").filter({ hasText: "已撤销，并已写入审计日志" })).toBeVisible();
  });

  test("non-org-admin organization page hides identity entry and never calls sensitive APIs", async ({ page }) => {
    const sensitivePaths: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (/\/idp$|\/domains$|scim-tokens/.test(path)) sensitivePaths.push(path);
    });
    await page.route("**/api/v1/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === "/api/v1/me") return json(route, 200, me("team_admin"));
      if (path === "/api/v1/organizations/current/members") return json(route, 200, { items: [] });
      if (path === "/api/v1/teams") return json(route, 200, { items: [], next_cursor: null });
      if (path === "/api/v1/organizations/current/quotas") return json(route, 200, { workspaces: 10, members: 20, budget_usd: 100, mcp_servers: 5 });
      return json(route, 404, errorBody(404, "fixture not found"));
    });

    await page.goto("/org");
    await expect(page.getByTestId("org-page")).toBeVisible();
    await expect(page.getByTestId("identity-entry")).toHaveCount(0);
    await expect(page.getByText("当前角色无权管理企业身份接入")).toBeVisible();
    expect(sensitivePaths).toEqual([]);
  });
});
