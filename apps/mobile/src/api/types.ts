// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

export interface AuthConfig {
  dev_login: boolean;
  oidc: {
    enabled: boolean;
    mode: string;
    login_url: string;
  };
  roles: string[];
}

export interface SessionInfo {
  user_id: string;
  org_id: string;
  expires_at: string;
  issued_at?: string;
}

export interface UserSummary {
  id: string;
  email: string;
  display_name: string;
  status: string;
  created_at: string;
}

export interface OrgSummary {
  id: string;
  slug: string;
  name: string;
  role: string;
  plan?: string;
}

export interface DevLoginResponse {
  session: SessionInfo;
  user: UserSummary;
  org: OrgSummary;
  csrf_token: string;
}

export interface RefreshResponse {
  ok: boolean;
  session: SessionInfo;
  csrf_token: string;
}

export interface MeResponse {
  user: UserSummary;
  orgs: OrgSummary[];
  active_org: OrgSummary;
  permissions: string[];
  roles_allowed: string[];
  active_role: string;
  entitlements: unknown[];
}

export type NotificationKind = "approval" | "task" | "system" | string;

export interface NotificationItem {
  id: string;
  /** Present only when the caller has tenant-scope read (org_admin / auditor). */
  user_id?: string;
  kind: NotificationKind;
  title: string;
  body: string;
  ref: Record<string, unknown> | null;
  read_at: string | null;
  created_at: string;
}

export interface NotificationReadAllResponse {
  updated: number;
  read_at: string;
  request_id?: string;
}

export type TaskState = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface TaskItem {
  id: string;
  org_id: string;
  team_id: string;
  app_id: string;
  deployment_id: string | null;
  release_id: string | null;
  created_by: string;
  state: TaskState;
  request_id: string;
  created_at: string;
  updated_at: string;
  input?: unknown;
}

export interface TaskRun {
  id: string;
  org_id: string;
  task_id: string;
  release_id: string | null;
  state: string;
  started_at: string | null;
  ended_at: string | null;
  usage: unknown;
  error: string | null;
  request_id: string;
  created_at: string;
  updated_at: string;
}

export interface TaskArtifact {
  id: string;
  run_id: string;
  task_id: string;
  org_id: string;
  kind: string;
  storage_ref?: string;
  sha256: string;
  size: number;
  created_at: string;
}

export interface TaskEvent {
  id: string;
  org_id: string;
  task_id: string;
  run_id: string | null;
  state: string;
  reason: string | null;
  actor: { type: string; id: string | null };
  metadata: Record<string, unknown> | null;
  at: string;
  created_at: string;
}

export interface TaskDetail extends TaskItem {
  runs: TaskRun[];
  artifacts: TaskArtifact[];
  events: TaskEvent[];
}

export interface CursorPage<T> {
  items: T[];
  next_cursor: string | null;
}

export interface OffsetPage<T> {
  items: T[];
  next_offset: number | null;
  request_id?: string;
}

export type ApprovalSource = "app_entitlement" | "mcp_tool";
export type ApprovalDecisionValue = "approve" | "reject";
export type ApprovalDecisionStatus = "approved" | "rejected";

export interface ApprovalResource {
  type: string;
  id: string;
  name: string | null;
}

export interface ApprovalItem {
  id: string;
  source: ApprovalSource;
  title: string;
  status: "pending";
  requested_by: string;
  team_id: string | null;
  resource: ApprovalResource;
  action_endpoint: string;
  metadata: Record<string, unknown>;
  created_at: string | null;
  expires_at: string | null;
}

export interface ApprovalDecision {
  id: string;
  source: ApprovalSource;
  status: ApprovalDecisionStatus;
  changed: boolean;
  requested_by: string;
  team_id: string | null;
  resource: ApprovalResource;
  decided_by: string | null;
  decided_at: string | null;
  comment: string | null;
  request_id?: string;
}

export type ApplicationStatus = "draft" | "building" | "testing" | "released" | "live" | "suspended" | "retired";
export type ApplicationVisibility = "private" | "team" | "org";

export interface LightApplication {
  id: string;
  org_id: string;
  team_id: string;
  name: string;
  slug: string;
  description: string | null;
  status: ApplicationStatus;
  visibility: ApplicationVisibility;
  owner_user_id: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  allowed_next_status: ApplicationStatus | null;
  /** Reserved for a future server contract; the current list endpoint does not return entry URLs. */
  url?: string | null;
  entry_url?: string | null;
}

export type DeploymentStatus =
  | "queued"
  | "provisioning"
  | "deploying"
  | "running"
  | "degraded"
  | "stopped"
  | "failed"
  | "deleted";

export interface DeploymentItem {
  id: string;
  org_id: string;
  team_id: string;
  app_id: string;
  app_name: string;
  release_id: string;
  release_version: number;
  runtime_profile_id: string;
  runtime_profile_name: string;
  mode: string;
  status: DeploymentStatus;
  url: string | null;
  quota: unknown;
  retention_policy: unknown;
  failure_reason: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export type DevicePlatform = "desktop" | "mobile" | "web";
export type DeviceState = "active" | "revoked";

export interface DeviceItem {
  id: string;
  org_id?: string;
  user_id?: string;
  platform: DevicePlatform;
  name: string;
  state: DeviceState;
  last_seen_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

export interface DeviceRegisterResponse {
  device: DeviceItem & { org_id: string; user_id: string };
  pairing_code: string;
  pairing_code_expires_at: string;
  request_id?: string;
}

export interface DeviceRevokeResponse {
  device: DeviceItem & { org_id: string; user_id: string };
  sessions_revoked: number;
  request_id?: string;
}
