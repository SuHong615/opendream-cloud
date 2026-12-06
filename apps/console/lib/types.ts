// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
export type WorkspaceState =
  | "provisioning"
  | "starting"
  | "ready"
  | "idle"
  | "stopping"
  | "stopped"
  | "error"
  | "deleting"
  | "deleted";

export interface WorkspaceResources {
  cpu?: string;
  memory?: string;
}

export interface Workspace {
  id: string;
  org_id: string;
  team_id?: string | null;
  owner_user_id: string;
  display_name: string;
  slug?: string | null;
  state: WorkspaceState;
  state_reason?: string | null;
  /** Console progress stage derived from state (G2-WC-03, backend closed). */
  stage?: string | null;
  host: string;
  url?: string | null;
  resources?: WorkspaceResources;
  storage?: { size?: string | null; retain?: boolean };
  destroy_scheduled_at?: string | null;
  created_at: string;
  updated_at: string;
  /** Console enrichment (optional; not yet in openapi — G2-WC-03). */
  last_active_at?: string | null;
  last_session_title?: string | null;
  skill_count?: number;
  mcp_count?: number;
  pvc_size?: string | null;
}

export interface WorkspaceEvent {
  id: string;
  workspace_id: string;
  seq: number;
  type: string;
  from_state?: WorkspaceState | null;
  to_state?: WorkspaceState | null;
  reason?: string | null;
  message?: string | null;
  created_at: string;
}

export interface AccessTicket {
  workspace_id?: string;
  url: string;
  base_url?: string;
  ticket?: string;
  expires_in: number;
  mode: "redirect" | "embed";
  fallback_url?: string;
}

export interface OrgSummary {
  id: string;
  name: string;
  slug?: string;
  role: string;
  plan?: string;
}

export interface Me {
  user: {
    id: string;
    email: string;
    display_name: string;
    avatar_url?: string | null;
    locale?: string;
    status: string;
    created_at?: string;
  };
  orgs: OrgSummary[];
  active_org: OrgSummary;
  permissions: string[];
  roles_allowed: string[];
  active_role: string;
  entitlements?: {
    max_workspaces?: number;
    default_model?: string;
    features?: string[];
  };
}

export interface Model {
  id: string;
  name: string;
  provider?: string;
  context_window?: number;
  capabilities?: string[];
  status?: string;
  price_in?: string | number;
  price_out?: string | number;
  is_default?: boolean;
}

/** Model center (task-18 backend contract). */
export interface ModelProviderPreset {
  id: string;
  name: string;
  kind: string;
  base_url: string;
  default_models?: string[];
  docs_url?: string | null;
}

export interface ProviderModel {
  id: string;
  name: string;
}

export type ProviderHealth = "healthy" | "unhealthy" | "unknown" | string;

export interface ModelProvider {
  id: string;
  name: string;
  kind: string;
  base_url: string;
  region?: string | null;
  enabled: boolean;
  is_active: boolean;
  health: ProviderHealth;
  last_check_at?: string | null;
  models_count?: number;
  models?: ProviderModel[];
  default_model_id?: string | null;
  default_model?: string | null;
  api_key_masked?: string | null;
  preset_id?: string | null;
}

export interface ProviderTestResult {
  ok: boolean;
  latency_ms?: number;
  models?: ProviderModel[];
  error_code?: string | null;
  message?: string | null;
  request_id?: string;
}

export interface ProviderInput {
  name: string;
  kind: string;
  base_url: string;
  api_key?: string;
  models?: string[];
  default_model?: string;
  preset_id?: string;
  enabled?: boolean;
}

export interface OpencodeConfigPreview {
  [key: string]: unknown;
}

export interface ApiErrorBody {
  code: string;
  reason?: string;
  message: string;
  details?: Record<string, unknown>;
  request_id: string;
}

export interface ApiErrorEnvelope {
  error: ApiErrorBody;
}

export interface Team {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  is_default: boolean;
  member_count: number;
  created_at: string;
  updated_at: string;
}

export interface TeamMember {
  id?: string;
  team_id: string;
  user_id: string;
  role: string;
  email: string;
  display_name: string;
  created_at: string;
}

export interface ScimToken {
  id: string;
  org_id?: string;
  label: string | null;
  prefix?: string | null;
  created_by?: string | null;
  created_at: string;
  last_used_at?: string | null;
  expires_at?: string | null;
  revoked_at?: string | null;
  plaintext?: string;
  warning?: string;
}

export interface OrgDomain {
  id: string;
  org_id?: string;
  domain: string;
  verified: boolean;
  verified_at?: string | null;
  verification_token?: string | null;
  created_at: string;
}

export interface IdpConfig {
  org_id?: string;
  issuer: string | null;
  client_id: string | null;
  scopes?: string | null;
  group_claim?: string | null;
  jit_enabled?: boolean;
  scim_only?: boolean;
  enabled?: boolean;
  has_client_secret?: boolean;
  updated_at?: string | null;
}

export interface SwitchOrgResponse {
  session: { user_id: string; org_id: string; expires_at: string };
  org: OrgSummary & { role: string };
  csrf_token: string;
}
