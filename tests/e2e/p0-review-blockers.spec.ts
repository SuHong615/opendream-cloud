// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { expect, test, type Page, type Route } from "@playwright/test";
import { staticPermissionsForRole } from "@opendream-cloud/shared/permissions";

const READY = process.env.E2E_READY === "1";
const SKIP = "需 production console（E2E_READY=1）";

async function json(route: Route, status: number, body: unknown) {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

function me() {
  const permissions = staticPermissionsForRole("org_admin");
  const activeOrg = { id: "org-review", name: "Review 组织", slug: "review", role: "org_admin", plan: "P0 Review" };
  return {
    user: { id: "user-review", email: "review@example.test", display_name: "Review 用户", status: "active" },
    orgs: [activeOrg],
    active_org: activeOrg,
    permissions,
    roles_allowed: ["org_admin", "team_admin", "builder", "operator", "viewer", "auditor"],
    active_role: "org_admin",
    entitlements: { max_workspaces: 10, default_model: "review-model" },
  };
}

async function installConsoleApis(page: Page) {
  const calls: string[] = [];
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    calls.push(path);
    if (path === "/api/v1/me") return json(route, 200, me());
    if (path === "/api/v1/auth/csrf") return json(route, 200, { csrf_token: "review-csrf" });
    if (path === "/api/v1/apps") return json(route, 200, { items: [], next_cursor: null });
    if (path === "/api/v1/deployments") return json(route, 200, { items: [], next_cursor: null });
    if (path === "/api/v1/skills") return json(route, 200, { items: [], next_cursor: null });
    if (path === "/api/v1/skill-installations") return json(route, 200, { items: [] });
    return json(route, 404, {
      error: { code: "not_found", reason: "fixture_not_found", message: "fixture not found", request_id: "req-review" },
    });
  });
  return calls;
}

test.describe("P0 review blockers", () => {
  test.beforeEach(() => test.skip(!READY, SKIP));

  test("login reads runtime dev_login=true and shows the development form", async ({ page }) => {
    await page.route("**/api/v1/auth/config", (route) =>
      json(route, 200, { dev_login: true, oidc: { enabled: true, mode: "mock", login_url: "/api/v1/auth/login" } }),
    );
    await page.goto("/login");
    await expect(page.getByTestId("login-email")).toBeVisible();
    await expect(page.getByTestId("login-submit")).toBeVisible();
    await expect(page.getByTestId("dev-login-notice")).toContainText("开发登录");
    await expect(page.getByTestId("login-sso")).toHaveAttribute("href", /redirect=%2Fworkspaces/);
    await expect(page.getByText("Work / Studio / Library / Admin 四层业务入口")).toBeVisible();
  });

  test("login reads runtime dev_login=false and only offers enterprise SSO", async ({ page }) => {
    await page.route("**/api/v1/auth/config", (route) =>
      json(route, 200, { dev_login: false, oidc: { enabled: true, mode: "oidc", login_url: "/api/v1/auth/login" } }),
    );
    await page.goto("/login");
    await expect(page.getByTestId("login-sso")).toBeVisible();
    await expect(page.getByTestId("login-email")).toHaveCount(0);
    await expect(page.getByTestId("login-submit")).toHaveCount(0);
    await expect(page.getByTestId("dev-login-notice")).toHaveCount(0);
  });

  test("SSO failures show a friendly message and keep diagnostics collapsed", async ({ page }) => {
    await page.route("**/api/v1/auth/config", (route) =>
      json(route, 200, { dev_login: false, oidc: { enabled: true, mode: "oidc" } }),
    );
    await page.goto("/login?error=domain_not_claimed&reason=email%20domain%20is%20not%20verified&request_id=req_domain");
    await expect(page.getByTestId("login-error")).toContainText("该邮箱域名尚未被任何组织认领，请联系管理员或使用开发登录");
    const debug = page.getByTestId("login-error-debug");
    await expect(debug).not.toHaveAttribute("open", "");
    await debug.getByText("调试信息").click();
    await expect(debug).toContainText("domain_not_claimed");
    await expect(debug).toContainText("email domain is not verified");
    await expect(debug).toContainText("req_domain");
  });

  test("six v3.1 shells are navigable, read-only and use real APIs where frozen", async ({ page }) => {
    const calls = await installConsoleApis(page);

    for (const path of ["apps", "employees", "legions", "mcp", "files", "deployments"]) {
      await page.goto(`/${path}`);
      await expect(page.getByTestId(`${path}-page`)).toBeVisible();
      await expect(page.getByTestId("p1-planning-badge")).toContainText("P1 规划");
    }

    expect(calls).toContain("/api/v1/apps");
    expect(calls).toContain("/api/v1/deployments");

    await page.goto("/apps");
    await expect(page.getByTestId("apps-empty")).toContainText("暂无应用");
    await expect(page.getByRole("button", { name: /创建应用|新增应用|发布应用/ })).toHaveCount(0);

    await page.goto("/deployments");
    await expect(page.getByTestId("deployments-empty")).toContainText("暂无部署");
    await expect(page.getByRole("button", { name: /启动|停止|扩容|回滚/ })).toHaveCount(0);

    for (const path of ["employees", "legions", "mcp", "files"]) {
      await page.goto(`/${path}`);
      await expect(page.getByTestId("p1-readonly-banner")).toContainText("P0 只读空态壳");
      await expect(page.getByTestId("p1-dependencies")).toBeVisible();
      await expect(page.getByTestId("p1-readonly-boundary")).toBeVisible();
    }
  });

  test("skills shows only API data and never falls back to sample published metrics", async ({ page }) => {
    const calls = await installConsoleApis(page);
    await page.goto("/skills");
    await expect(page.getByText("还没有 Skill")).toBeVisible();
    for (const sample of ["代码规范检查", "发票抽取", "客服分诊", "4.6", "4.8", "12", "31"]) {
      await expect(page.getByText(sample, { exact: true })).toHaveCount(0);
    }
    expect(calls).toContain("/api/v1/skills");
    expect(calls).toContain("/api/v1/skill-installations");
  });

  test("icon metadata routes resolve successfully", async ({ request }) => {
    const svg = await request.get("/icon.svg");
    expect(svg.status()).toBe(200);
    expect(svg.headers()["content-type"]).toContain("image/svg+xml");
    const apple = await request.get("/apple-icon.png");
    expect(apple.status()).toBe(200);
    expect(apple.headers()["content-type"]).toContain("image/png");
  });
});
