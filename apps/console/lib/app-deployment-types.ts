// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

/** M4b2a application record returned by GET /api/v1/apps. */
export interface AppCenterApp {
  id: string;
  org_id: string;
  team_id: string;
  name: string;
  slug: string;
  description: string | null;
  status: string;
  visibility: string;
  owner_user_id: string;
  created_by: string;
  created_at: string | null;
  updated_at: string | null;
  allowed_next_status: string[];
}

/** M4b2a deployment record returned by GET /api/v1/deployments. */
export interface DeploymentRecord {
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
  status: string;
  url: string | null;
  quota: Record<string, unknown>;
  retention_policy: Record<string, unknown>;
  failure_reason: string | null;
  created_by: string;
  created_at: string | null;
  updated_at: string | null;
  deleted_at: string | null;
}

/** P1 task summary returned by GET /api/v1/tasks. */
export interface TaskSummary {
  id: string;
  org_id: string;
  team_id: string;
  app_id: string;
  deployment_id: string;
  release_id: string;
  created_by: string;
  state: string;
  request_id: string | null;
  created_at: string | null;
  updated_at: string | null;
}

/** M4c MCP connection summary returned by GET /api/v1/mcp/connections. */
export interface McpConnectionSummary {
  id: string;
  org_id: string;
  team_id: string | null;
  name: string;
  transport: string;
  endpoint_configured: boolean;
  auth_secret_ref_configured: boolean;
  state: string;
  created_at: number | string | null;
  updated_at: number | string | null;
}

/** M4b2a runtime profile summary returned by GET /api/v1/runtime-profiles. */
export interface RuntimeProfileSummary {
  id: string;
  name: string;
  mode: "shared" | "dedicated";
  status: string;
  platform_managed: boolean;
}