// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import type {
  ApprovalItem,
  AuthConfig,
  DeploymentItem,
  DeviceItem,
  DeviceRegisterResponse,
  LightApplication,
  MeResponse,
  NotificationItem,
  TaskDetail,
  TaskItem,
} from "../../src/api/types";

export const USER_ID = "00000000-0000-4000-8000-000000000001";
export const OTHER_USER_ID = "00000000-0000-4000-8000-000000000002";
export const ORG_ID = "00000000-0000-4000-8000-000000000010";
export const TEAM_ID = "00000000-0000-4000-8000-000000000020";
export const NOW = "2026-12-22T08:00:00.000Z";

export const ORG_ADMIN_PERMISSIONS = [
  "notify.read",
  "approval.read",
  "approval.decide",
  "app.entitlement.approve",
  "mcp.tool.approve",
  "work.task.read",
  "work.artifact.read",
  "app.read",
  "app.deployment.read",
  "device.register",
  "device.manage",
];

export function makeMe(
  input: {
    permissions?: string[];
    activeRole?: string;
    userId?: string;
    email?: string;
    displayName?: string;
    orgName?: string;
  } = {},
): MeResponse {
  const userId = input.userId ?? USER_ID;
  const role = input.activeRole ?? "org_admin";
  const org = {
    id: ORG_ID,
    slug: "acme",
    name: input.orgName ?? "Acme Org",
    role,
  };
  return {
    user: {
      id: userId,
      email: input.email ?? "admin@acme.test",
      display_name: input.displayName ?? "Ada Admin",
      status: "active",
      created_at: NOW,
    },
    orgs: [org],
    active_org: org,
    permissions: input.permissions ?? ORG_ADMIN_PERMISSIONS,
    roles_allowed: [role],
    active_role: role,
    entitlements: [],
  };
}

export const AUTH_CONFIG_DEV: AuthConfig = {
  dev_login: true,
  oidc: { enabled: false, mode: "", login_url: "" },
  roles: ["org_admin", "team_admin", "builder", "operator", "viewer", "auditor"],
};

export const AUTH_CONFIG_OIDC_ONLY: AuthConfig = {
  dev_login: false,
  oidc: { enabled: true, mode: "oauth2-proxy", login_url: "https://sso.example.test/login" },
  roles: ["org_admin"],
};

export function notification(overrides: Partial<NotificationItem> & { id: string }): NotificationItem {
  return {
    kind: "approval",
    title: "新的审批请求",
    body: "请处理待审批事项。",
    ref: { type: "approval", id: "ap-1" },
    read_at: null,
    created_at: NOW,
    ...overrides,
  };
}

export function approval(overrides: Partial<ApprovalItem> & { id: string }): ApprovalItem {
  const source = overrides.source ?? "app_entitlement";
  return {
    source,
    title: source === "app_entitlement" ? "App entitlement: Docs" : "MCP tool approval: docs.write",
    status: "pending",
    requested_by: OTHER_USER_ID,
    team_id: TEAM_ID,
    resource: {
      type: source,
      id: source === "app_entitlement" ? "app-1" : "tool-doc-write",
      name: source === "app_entitlement" ? "Docs" : "docs.write",
    },
    action_endpoint: `/api/v1/approvals/${overrides.id}/decision`,
    metadata: { team_name: "Core" },
    created_at: NOW,
    expires_at: null,
    ...overrides,
  };
}

export function task(overrides: Partial<TaskItem> & { id: string }): TaskItem {
  return {
    org_id: ORG_ID,
    team_id: TEAM_ID,
    app_id: "app-1",
    deployment_id: null,
    release_id: null,
    created_by: USER_ID,
    state: "succeeded",
    request_id: "req-1",
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

export function taskDetail(overrides: Partial<TaskDetail> & { id: string }): TaskDetail {
  return {
    ...task({ id: overrides.id }),
    input: { prompt: "hello" },
    runs: [
      {
        id: "run-1",
        org_id: ORG_ID,
        task_id: overrides.id,
        release_id: null,
        state: "succeeded",
        started_at: NOW,
        ended_at: NOW,
        usage: null,
        error: null,
        request_id: "req-1",
        created_at: NOW,
        updated_at: NOW,
      },
    ],
    artifacts: [
      {
        id: "artifact-1",
        run_id: "run-1",
        task_id: overrides.id,
        org_id: ORG_ID,
        kind: "document",
        storage_ref: "s3://bucket/artifact-1",
        sha256: "abc123",
        size: 2048,
        created_at: NOW,
      },
    ],
    events: [
      {
        id: "event-1",
        org_id: ORG_ID,
        task_id: overrides.id,
        run_id: "run-1",
        state: "succeeded",
        reason: "completed",
        actor: { type: "user", id: USER_ID },
        metadata: null,
        at: NOW,
        created_at: NOW,
      },
    ],
    ...overrides,
  };
}

export function lightApp(overrides: Partial<LightApplication> & { id: string }): LightApplication {
  return {
    org_id: ORG_ID,
    team_id: TEAM_ID,
    name: "Docs Assistant",
    slug: "docs-assistant",
    description: "真实已发布应用",
    status: "live",
    visibility: "org",
    owner_user_id: USER_ID,
    created_by: USER_ID,
    created_at: NOW,
    updated_at: NOW,
    allowed_next_status: null,
    ...overrides,
  };
}

export function deployment(overrides: Partial<DeploymentItem> & { id: string; app_id: string }): DeploymentItem {
  return {
    org_id: ORG_ID,
    team_id: TEAM_ID,
    app_name: "Docs Assistant",
    release_id: "release-1",
    release_version: 1,
    runtime_profile_id: "profile-1",
    runtime_profile_name: "default",
    mode: "shared",
    status: "running",
    url: "https://docs.acme.test",
    quota: null,
    retention_policy: null,
    failure_reason: null,
    created_by: USER_ID,
    created_at: NOW,
    updated_at: NOW,
    deleted_at: null,
    ...overrides,
  };
}

export function device(overrides: Partial<DeviceItem> & { id: string }): DeviceItem {
  return {
    org_id: ORG_ID,
    user_id: USER_ID,
    platform: "mobile",
    name: "Test Phone",
    state: "active",
    last_seen_at: NOW,
    created_at: NOW,
    revoked_at: null,
    ...overrides,
  };
}

export function registeredDevice(overrides: Partial<DeviceRegisterResponse["device"]> = {}): DeviceRegisterResponse {
  return {
    device: {
      id: "device-new",
      org_id: ORG_ID,
      user_id: USER_ID,
      platform: "mobile",
      name: "Test Phone",
      state: "active",
      last_seen_at: null,
      created_at: NOW,
      revoked_at: null,
      ...overrides,
    },
    pairing_code: "PAIR-123456",
    pairing_code_expires_at: NOW,
  };
}