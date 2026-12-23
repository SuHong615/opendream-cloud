// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { describe, expect, mock, test } from "bun:test";
import React from "react";
import { act } from "react-test-renderer";
import type { DevLoginResponse, MeResponse, NotificationItem, OffsetPage } from "../src/api/types";
import type { MobileRuntime } from "../src/runtime";
import { apiError, makeApi, MemoryStore } from "./helpers/api";
import { AUTH_CONFIG_DEV, AUTH_CONFIG_OIDC_ONLY, makeMe } from "./helpers/fixtures";
import { hasTestId, installNativeMocks, press, render, settle, textOf, typeText } from "./helpers/ui";

installNativeMocks();
const { MobileApp } = await import("../src/MobileApp");

function devLoginResponse(): DevLoginResponse {
  return {
    session: { user_id: "00000000-0000-4000-8000-000000000001", org_id: "00000000-0000-4000-8000-000000000010", expires_at: "2026-12-23T08:00:00.000Z" },
    user: { id: "00000000-0000-4000-8000-000000000001", email: "admin@acme.test", display_name: "Ada Admin", status: "active", created_at: "2026-12-22T08:00:00.000Z" },
    org: { id: "00000000-0000-4000-8000-000000000010", slug: "acme", name: "Acme Org", role: "org_admin" },
    csrf_token: "csrf-1",
  };
}

function emptyNotifications(): Promise<OffsetPage<NotificationItem>> {
  return Promise.resolve({ items: [], next_offset: null });
}

function unauthorizedProbe(): Promise<MeResponse> {
  throw apiError(401, "unauthorized", "not logged in");
}

function probeThenLogin(me: MeResponse): () => Promise<MeResponse> {
  let calls = 0;
  return async (): Promise<MeResponse> => {
    calls += 1;
    if (calls === 1) throw apiError(401, "unauthorized", "not logged in");
    return me;
  };
}

function makeRuntime(overrides: Partial<MobileRuntime> = {}): MobileRuntime {
  const store = new MemoryStore();
  return {
    api: makeApi(),
    store,
    defaultDeviceName: "Test Phone",
    openUrl: async () => undefined,
    restoreCsrfToken: async () => undefined,
    clearCsrfToken: async () => undefined,
    ...overrides,
  };
}

describe("MobileApp session flow", () => {
  test("shows the config error screen when the API base is invalid", async () => {
    const renderer = await render(<MobileApp config={{ ok: false, message: "未配置 EXPO_PUBLIC_API_BASE_URL。" }} />);
    expect(hasTestId(renderer, "config-error")).toBe(true);
    expect(textOf(renderer)).toContain("API 地址配置无效");
  });

  test("shows the startup error screen when no runtime is provided", async () => {
    const renderer = await render(<MobileApp config={{ ok: true, baseUrl: "https://api.example.test" }} />);
    expect(textOf(renderer)).toContain("移动端运行时未初始化");
  });

  test("shows the OIDC-not-wired login when dev_login is disabled", async () => {
    const runtime = makeRuntime({
      api: makeApi({
        getAuthConfig: mock(async () => AUTH_CONFIG_OIDC_ONLY),
        getMe: mock(unauthorizedProbe),
      }),
    });
    const renderer = await render(<MobileApp config={{ ok: true, baseUrl: "https://api.example.test" }} runtime={runtime} />);
    expect(hasTestId(renderer, "oidc-not-wired")).toBe(true);
    expect(textOf(renderer)).toContain("OIDC 登录尚未接入移动端回调");
  });

  test("dev-login signs in and renders all five real entries", async () => {
    const me = makeMe();
    const runtime = makeRuntime({
      api: makeApi({
        getAuthConfig: mock(async () => AUTH_CONFIG_DEV),
        devLogin: mock(async () => devLoginResponse()),
        getMe: mock(probeThenLogin(me)),
        listNotifications: mock(emptyNotifications),
      }),
    });
    const renderer = await render(<MobileApp config={{ ok: true, baseUrl: "https://api.example.test" }} runtime={runtime} />);

    await typeText(renderer, "login-email", "admin@acme.test");
    await press(renderer, "login-submit");

    expect(textOf(renderer)).toContain("Acme Org");
    expect(textOf(renderer)).toContain("Ada Admin");
    for (const tab of ["notifications", "tasks", "approvals", "apps", "devices"]) {
      expect(hasTestId(renderer, `tab-${tab}`)).toBe(true);
    }
    // The default tab is notifications; the shell header carries the org/role identity.
    expect(textOf(renderer)).toContain("组织管理员");
  });

  test("logout clears the session and returns to the signed-out notice", async () => {
    const me = makeMe();
    const store = new MemoryStore();
    const logout = mock(async () => undefined);
    const runtime = makeRuntime({
      api: makeApi({
        getAuthConfig: mock(async () => AUTH_CONFIG_DEV),
        devLogin: mock(async () => devLoginResponse()),
        getMe: mock(probeThenLogin(me)),
        logout,
        listNotifications: mock(emptyNotifications),
      }),
      store,
      clearCsrfToken: mock(async () => undefined),
    });
    const renderer = await render(<MobileApp config={{ ok: true, baseUrl: "https://api.example.test" }} runtime={runtime} />);

    await typeText(renderer, "login-email", "admin@acme.test");
    await press(renderer, "login-submit");
    await press(renderer, "logout-button");

    expect(logout).toHaveBeenCalledTimes(1);
    expect(textOf(renderer)).toContain("已退出登录");
  });

  test("restores a revoked-device marker and offers re-login", async () => {
    const store = new MemoryStore();
    store.values.set(
      "opendream.mobile.revoked_device",
      JSON.stringify({ deviceName: "Stolen Phone", revokedAt: "2026-12-22T08:05:00.000Z" }),
    );
    const runtime = makeRuntime({
      api: makeApi({
        getAuthConfig: mock(async () => AUTH_CONFIG_DEV),
        getMe: mock(async (): Promise<MeResponse> => {
          throw apiError(401, "unauthorized", "session invalid");
        }),
      }),
      store,
    });
    const renderer = await render(<MobileApp config={{ ok: true, baseUrl: "https://api.example.test" }} runtime={runtime} />);

    expect(hasTestId(renderer, "state-device-revoked")).toBe(true);
    expect(textOf(renderer)).toContain("设备已撤销");
    expect(textOf(renderer)).toContain("Stolen Phone");
    expect(hasTestId(renderer, "revoked-relogin")).toBe(true);
  });

  test("shows the startup error screen when the session probe fails with a non-401 error", async () => {
    const runtime = makeRuntime({
      api: makeApi({
        getAuthConfig: mock(async () => AUTH_CONFIG_DEV),
        getMe: mock(async (): Promise<MeResponse> => {
          throw apiError(503, "unavailable", "control-plane unavailable");
        }),
      }),
    });
    const renderer = await render(<MobileApp config={{ ok: true, baseUrl: "https://api.example.test" }} runtime={runtime} />);
    expect(textOf(renderer)).toContain("无法连接云端控制面");
    expect(textOf(renderer)).toContain("control-plane unavailable");
  });

  test("turns a live unauthorized signal into the expired session state", async () => {
    const me = makeMe();
    const runtime = makeRuntime({
      api: makeApi({
        getAuthConfig: mock(async () => AUTH_CONFIG_DEV),
        devLogin: mock(async () => devLoginResponse()),
        getMe: mock(probeThenLogin(me)),
        listNotifications: mock(emptyNotifications),
      }),
      clearCsrfToken: mock(async () => undefined),
    });
    const renderer = await render(<MobileApp config={{ ok: true, baseUrl: "https://api.example.test" }} runtime={runtime} unauthorizedSignal={0} />);

    await typeText(renderer, "login-email", "admin@acme.test");
    await press(renderer, "login-submit");
    expect(textOf(renderer)).toContain("Acme Org");

    await act(async () => {
      renderer.update(<MobileApp config={{ ok: true, baseUrl: "https://api.example.test" }} runtime={runtime} unauthorizedSignal={1} />);
    });
    await settle();
    expect(textOf(renderer)).toContain("登录会话已失效，请重新登录。");
  });
});
