// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { describe, expect, mock, test } from "bun:test";
import type { ApiClient, ApiRequestOptions } from "../src/api/client";
import { createMobileApi } from "../src/api/endpoints";

interface RecordedCall {
  path: string;
  options: ApiRequestOptions | undefined;
}

function fakeClient(response: unknown = { ok: true }): { client: ApiClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const client: ApiClient = {
    baseUrl: "https://api.example.test",
    request: async <T,>(path: string, options?: ApiRequestOptions): Promise<T> => {
      calls.push({ path, options });
      return response as T;
    },
  };
  return { client, calls };
}

describe("auth endpoints", () => {
  test("getAuthConfig probes /api/v1/auth/config without firing the global 401 handler", async () => {
    const signal = new AbortController().signal;
    const { client, calls } = fakeClient({ dev_login: true });
    const api = createMobileApi(client);
    const result = await api.getAuthConfig({ signal });
    expect(result.dev_login).toBe(true);
    expect(calls[0]?.path).toBe("/api/v1/auth/config");
    expect(calls[0]?.options?.signal).toBe(signal);
    expect(calls[0]?.options?.skipUnauthorizedHandler).toBe(true);
    expect(calls[0]?.options?.method).toBeUndefined();
  });

  test("devLogin posts the email and hands the issued CSRF token to the runtime hook", async () => {
    const { client, calls } = fakeClient({ csrf_token: "csrf-login" });
    const onCsrfToken = mock((_token: string) => undefined);
    const api = createMobileApi(client, { onCsrfToken });

    await api.devLogin("admin@acme.test");

    expect(calls[0]?.path).toBe("/api/v1/auth/dev-login");
    expect(calls[0]?.options?.method).toBe("POST");
    expect(calls[0]?.options?.body).toEqual({ email: "admin@acme.test" });
    expect(calls[0]?.options?.skipUnauthorizedHandler).toBe(true);
    expect(onCsrfToken).toHaveBeenCalledTimes(1);
    expect(onCsrfToken).toHaveBeenCalledWith("csrf-login");
  });

  test("getMe restores the session with the probe flag and forwards the abort signal", async () => {
    const signal = new AbortController().signal;
    const { client, calls } = fakeClient({ user: { id: "u-1" } });
    const api = createMobileApi(client);
    await api.getMe({ signal });
    expect(calls[0]?.path).toBe("/api/v1/me");
    expect(calls[0]?.options?.signal).toBe(signal);
    expect(calls[0]?.options?.skipUnauthorizedHandler).toBe(true);
    expect(calls[0]?.options?.method).toBeUndefined();
  });

  test("refresh rotates the CSRF token and logout posts to the real endpoints", async () => {
    const { client, calls } = fakeClient({ csrf_token: "csrf-refreshed" });
    const onCsrfToken = mock((_token: string) => undefined);
    const api = createMobileApi(client, { onCsrfToken });

    await api.refresh();
    expect(calls[0]?.path).toBe("/api/v1/auth/refresh");
    expect(calls[0]?.options?.method).toBe("POST");
    expect(calls[0]?.options?.skipUnauthorizedHandler).toBeUndefined();
    expect(onCsrfToken).toHaveBeenCalledWith("csrf-refreshed");

    await api.logout();
    expect(calls[1]?.path).toBe("/api/v1/auth/logout");
    expect(calls[1]?.options?.method).toBe("POST");
  });

  test("works without hooks so CSRF rotation is optional for callers", async () => {
    const { client } = fakeClient({ csrf_token: "csrf-login" });
    const api = createMobileApi(client);
    const result = await api.devLogin("admin@acme.test");
    expect(result.csrf_token).toBe("csrf-login");
  });
});

describe("notification endpoints", () => {
  test("lists notifications with default pagination and only sends unread when requested", async () => {
    const signal = new AbortController().signal;
    const { client, calls } = fakeClient({ items: [], next_offset: null });
    const api = createMobileApi(client);

    await api.listNotifications({ signal });
    expect(calls[0]?.path).toBe("/api/v1/notifications");
    expect(calls[0]?.options?.signal).toBe(signal);
    expect(calls[0]?.options?.query).toEqual({ unread: undefined, limit: 50, offset: 0 });

    await api.listNotifications({ unreadOnly: true, limit: 10, offset: 20 });
    expect(calls[1]?.options?.query).toEqual({ unread: "1", limit: 10, offset: 20 });

    await api.listNotifications({ unreadOnly: false });
    expect(calls[2]?.options?.query).toEqual({ unread: undefined, limit: 50, offset: 0 });
  });

  test("marks one notification read and marks all read via POST", async () => {
    const { client, calls } = fakeClient({ updated: 2 });
    const api = createMobileApi(client);

    await api.markNotificationRead("n/1");
    expect(calls[0]?.path).toBe("/api/v1/notifications/n%2F1/read");
    expect(calls[0]?.options?.method).toBe("POST");

    await api.markAllNotificationsRead();
    expect(calls[1]?.path).toBe("/api/v1/notifications/read-all");
    expect(calls[1]?.options?.method).toBe("POST");
  });
});

describe("task endpoints", () => {
  test("lists real /api/v1/tasks with optional state and pagination", async () => {
    const signal = new AbortController().signal;
    const { client, calls } = fakeClient({ items: [], next_cursor: null });
    const api = createMobileApi(client);

    await api.listTasks({ signal });
    expect(calls[0]?.path).toBe("/api/v1/tasks");
    expect(calls[0]?.options?.signal).toBe(signal);
    expect(calls[0]?.options?.query).toEqual({ state: undefined, limit: 50, offset: 0 });

    await api.listTasks({ state: "running", limit: 15, offset: 5 });
    expect(calls[1]?.options?.query).toEqual({ state: "running", limit: 15, offset: 5 });
  });

  test("fetches a task detail by encoded id", async () => {
    const signal = new AbortController().signal;
    const { client, calls } = fakeClient({ id: "task-1" });
    const api = createMobileApi(client);

    await api.getTask("task/1", { signal });
    expect(calls[0]?.path).toBe("/api/v1/tasks/task%2F1");
    expect(calls[0]?.options?.signal).toBe(signal);
    expect(calls[0]?.options?.method).toBeUndefined();
  });
});

describe("approval endpoints", () => {
  test("lists the aggregate read model and filters by source", async () => {
    const signal = new AbortController().signal;
    const { client, calls } = fakeClient({ items: [], next_offset: null });
    const api = createMobileApi(client);

    await api.listApprovals({ signal });
    expect(calls[0]?.path).toBe("/api/v1/approvals");
    expect(calls[0]?.options?.signal).toBe(signal);
    expect(calls[0]?.options?.query).toEqual({ source: undefined, limit: 50, offset: 0 });

    await api.listApprovals({ source: "mcp_tool", limit: 25, offset: 25 });
    expect(calls[1]?.options?.query).toEqual({ source: "mcp_tool", limit: 25, offset: 25 });
  });

  test("posts the source-aligned decision payload to /approvals/:id/decision", async () => {
    const decision = { id: "ap-1", status: "approved", changed: true };
    const { client, calls } = fakeClient(decision);
    const api = createMobileApi(client);

    const result = await api.decideApproval("ap/1", {
      source: "app_entitlement",
      decision: "approve",
      reason: "looks good",
    });

    expect(result.id).toBe("ap-1");
    expect(result.status).toBe("approved");
    expect(result.changed).toBe(true);
    expect(calls[0]?.path).toBe("/api/v1/approvals/ap%2F1/decision");
    expect(calls[0]?.options?.method).toBe("POST");
    expect(calls[0]?.options?.body).toEqual({
      source: "app_entitlement",
      decision: "approve",
      reason: "looks good",
    });
  });
});

describe("light app and deployment endpoints", () => {
  test("lists only published work apps through /api/v1/apps?scope=work", async () => {
    const signal = new AbortController().signal;
    const { client, calls } = fakeClient({ items: [], next_cursor: null });
    const api = createMobileApi(client);

    await api.listApps({ signal });
    expect(calls[0]?.path).toBe("/api/v1/apps");
    expect(calls[0]?.options?.query).toEqual({ scope: "work" });
    expect(calls[0]?.options?.signal).toBe(signal);
    expect(calls[0]?.options?.method).toBeUndefined();
  });

  test("looks up running deployments with explicit status and app filters", async () => {
    const signal = new AbortController().signal;
    const { client, calls } = fakeClient({ items: [], next_cursor: null });
    const api = createMobileApi(client);

    await api.listDeployments({ signal });
    expect(calls[0]?.path).toBe("/api/v1/deployments");
    expect(calls[0]?.options?.signal).toBe(signal);
    expect(calls[0]?.options?.query).toEqual({ status: undefined, app_id: undefined, limit: 50, offset: 0 });

    await api.listDeployments({ status: "running", appId: "app-1", limit: 20, offset: 10 });
    expect(calls[1]?.options?.query).toEqual({ status: "running", app_id: "app-1", limit: 20, offset: 10 });
  });
});

describe("device endpoints", () => {
  test("lists devices with state and pagination filters", async () => {
    const signal = new AbortController().signal;
    const { client, calls } = fakeClient({ items: [], next_offset: null });
    const api = createMobileApi(client);

    await api.listDevices({ signal });
    expect(calls[0]?.path).toBe("/api/v1/devices");
    expect(calls[0]?.options?.signal).toBe(signal);
    expect(calls[0]?.options?.query).toEqual({ state: undefined, limit: 50, offset: 0 });

    await api.listDevices({ state: "active", limit: 5, offset: 1 });
    expect(calls[1]?.options?.query).toEqual({ state: "active", limit: 5, offset: 1 });
  });

  test("registers this device as platform=mobile and revokes by encoded id", async () => {
    const { client, calls } = fakeClient({ device: { id: "d-1" }, pairing_code: "PAIR-1" });
    const api = createMobileApi(client);

    await api.registerDevice("My Phone");
    expect(calls[0]?.path).toBe("/api/v1/devices");
    expect(calls[0]?.options?.method).toBe("POST");
    expect(calls[0]?.options?.body).toEqual({ platform: "mobile", name: "My Phone" });

    await api.revokeDevice("dev/1");
    expect(calls[1]?.path).toBe("/api/v1/devices/dev%2F1/revoke");
    expect(calls[1]?.options?.method).toBe("POST");
  });
});
