// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import type { ApiClient } from "./client";
import type {
  ApprovalDecision,
  ApprovalDecisionValue,
  ApprovalItem,
  ApprovalSource,
  AuthConfig,
  CursorPage,
  DeploymentItem,
  DeploymentStatus,
  DevLoginResponse,
  DeviceItem,
  DeviceRegisterResponse,
  DeviceRevokeResponse,
  DeviceState,
  LightApplication,
  MeResponse,
  NotificationItem,
  NotificationReadAllResponse,
  OffsetPage,
  RefreshResponse,
  TaskDetail,
  TaskItem,
  TaskState,
} from "./types";

export interface RequestHookOptions {
  signal?: AbortSignal;
}

export interface NotificationListOptions extends RequestHookOptions {
  unreadOnly?: boolean;
  limit?: number;
  offset?: number;
}

export interface TaskListOptions extends RequestHookOptions {
  state?: TaskState;
  limit?: number;
  offset?: number;
}

export interface ApprovalListOptions extends RequestHookOptions {
  source?: ApprovalSource;
  limit?: number;
  offset?: number;
}

export interface DeviceListOptions extends RequestHookOptions {
  state?: DeviceState;
  limit?: number;
  offset?: number;
}

export interface DeploymentListOptions extends RequestHookOptions {
  status?: DeploymentStatus;
  appId?: string;
  limit?: number;
  offset?: number;
}

export interface MobileApiHooks {
  /** Called whenever the server issues or rotates a CSRF token in a response body. */
  onCsrfToken?: (token: string) => void;
}

export function createMobileApi(client: ApiClient, hooks: MobileApiHooks = {}) {
  return {
    getAuthConfig: (options: RequestHookOptions = {}) =>
      client.request<AuthConfig>("/api/v1/auth/config", {
        signal: options.signal,
        skipUnauthorizedHandler: true,
      }),
    devLogin: async (email: string) => {
      const result = await client.request<DevLoginResponse>("/api/v1/auth/dev-login", {
        method: "POST",
        body: { email },
        skipUnauthorizedHandler: true,
      });
      hooks.onCsrfToken?.(result.csrf_token);
      return result;
    },
    getMe: (options: RequestHookOptions = {}) =>
      client.request<MeResponse>("/api/v1/me", {
        signal: options.signal,
        skipUnauthorizedHandler: true,
      }),
    refresh: async () => {
      const result = await client.request<RefreshResponse>("/api/v1/auth/refresh", { method: "POST" });
      hooks.onCsrfToken?.(result.csrf_token);
      return result;
    },
    logout: () => client.request<void>("/api/v1/auth/logout", { method: "POST" }),

    listNotifications: (options: NotificationListOptions = {}) =>
      client.request<OffsetPage<NotificationItem>>("/api/v1/notifications", {
        signal: options.signal,
        query: {
          unread: options.unreadOnly ? "1" : undefined,
          limit: options.limit ?? 50,
          offset: options.offset ?? 0,
        },
      }),
    markNotificationRead: (id: string) =>
      client.request<NotificationItem>(`/api/v1/notifications/${encodeURIComponent(id)}/read`, { method: "POST" }),
    markAllNotificationsRead: () =>
      client.request<NotificationReadAllResponse>("/api/v1/notifications/read-all", { method: "POST" }),

    listTasks: (options: TaskListOptions = {}) =>
      client.request<CursorPage<TaskItem>>("/api/v1/tasks", {
        signal: options.signal,
        query: {
          state: options.state,
          limit: options.limit ?? 50,
          offset: options.offset ?? 0,
        },
      }),
    getTask: (id: string, options: RequestHookOptions = {}) =>
      client.request<TaskDetail>(`/api/v1/tasks/${encodeURIComponent(id)}`, { signal: options.signal }),

    listApprovals: (options: ApprovalListOptions = {}) =>
      client.request<OffsetPage<ApprovalItem>>("/api/v1/approvals", {
        signal: options.signal,
        query: {
          source: options.source,
          limit: options.limit ?? 50,
          offset: options.offset ?? 0,
        },
      }),
    decideApproval: (
      id: string,
      input: { source: ApprovalSource; decision: ApprovalDecisionValue; reason?: string },
    ) =>
      client.request<ApprovalDecision>(`/api/v1/approvals/${encodeURIComponent(id)}/decision`, {
        method: "POST",
        body: input,
      }),

    /** Published work apps the current principal may use (the endpoint never returns a URL today). */
    listApps: (options: RequestHookOptions = {}) =>
      client.request<CursorPage<LightApplication>>("/api/v1/apps", {
        signal: options.signal,
        query: { scope: "work" },
      }),
    listDeployments: (options: DeploymentListOptions = {}) =>
      client.request<CursorPage<DeploymentItem>>("/api/v1/deployments", {
        signal: options.signal,
        query: {
          status: options.status,
          app_id: options.appId,
          limit: options.limit ?? 50,
          offset: options.offset ?? 0,
        },
      }),

    listDevices: (options: DeviceListOptions = {}) =>
      client.request<OffsetPage<DeviceItem>>("/api/v1/devices", {
        signal: options.signal,
        query: {
          state: options.state,
          limit: options.limit ?? 50,
          offset: options.offset ?? 0,
        },
      }),
    registerDevice: (name: string) =>
      client.request<DeviceRegisterResponse>("/api/v1/devices", {
        method: "POST",
        body: { platform: "mobile", name },
      }),
    revokeDevice: (id: string) =>
      client.request<DeviceRevokeResponse>(`/api/v1/devices/${encodeURIComponent(id)}/revoke`, { method: "POST" }),
  };
}

export type MobileApi = ReturnType<typeof createMobileApi>;
