-- 0001_init.sql — control-plane MVP schema, PostgreSQL 16 translation of db/migrations/0001_init.sql
-- P0-M1: real PG DDL. Conventions (frozen):
--   * tenant key is org_id (orgs.id == Tenant); no tenant_id rename
--   * UUIDs are stored as text (application-generated crypto.randomUUID); kept consistent for every table
--   * timestamps are bigint epoch milliseconds
--   * JSON payloads are jsonb
--   * money is numeric(18,6)
-- Every statement is idempotent so the migration can be re-executed safely in a fresh schema.

CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY,
  email text NOT NULL UNIQUE,
  display_name text NOT NULL,
  avatar_url text,
  locale text NOT NULL DEFAULT 'zh-CN',
  status text NOT NULL DEFAULT 'active',
  last_login_at bigint,
  created_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS orgs (
  id text PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  kind text NOT NULL DEFAULT 'personal',
  plan text NOT NULL DEFAULT 'free',
  settings jsonb,
  data_region text NOT NULL DEFAULT 'cn-hangzhou',
  status text NOT NULL DEFAULT 'active',
  created_at bigint NOT NULL,
  deleted_at bigint
);

CREATE TABLE IF NOT EXISTS memberships (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner','admin','member','viewer')),
  status text NOT NULL DEFAULT 'active',
  invited_by text,
  invited_at bigint,
  joined_at bigint,
  created_at bigint NOT NULL,
  UNIQUE (org_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships(user_id, status);
CREATE INDEX IF NOT EXISTS idx_memberships_org_role ON memberships(org_id, role);

CREATE TABLE IF NOT EXISTS api_keys (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  prefix text NOT NULL UNIQUE,
  key_hash text NOT NULL,
  key_version integer NOT NULL DEFAULT 1,
  scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_used_at bigint,
  expires_at bigint,
  revoked_at bigint,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_api_keys_org ON api_keys(org_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_prefix ON api_keys(prefix);

CREATE TABLE IF NOT EXISTS workspaces (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  owner_user_id text NOT NULL REFERENCES users(id),
  display_name text NOT NULL,
  slug text NOT NULL,
  state text NOT NULL CHECK (state IN ('provisioning','starting','ready','idle','stopping','stopped','error','deleting','deleted')),
  state_reason text,
  host text NOT NULL UNIQUE,
  image text NOT NULL,
  image_digest text NOT NULL,
  cpu_request text NOT NULL DEFAULT '4',
  mem_request text NOT NULL DEFAULT '8Gi',
  pvc_size text NOT NULL DEFAULT '20Gi',
  pvc_name text,
  config_revision bigint NOT NULL DEFAULT 1,
  model_default text,
  last_activity_at bigint,
  idle_since bigint,
  destroy_requested_at bigint,
  destroy_scheduled_at bigint,
  deleted_at bigint,
  snapshot_id text,
  version bigint NOT NULL DEFAULT 0,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ws_owner_alive ON workspaces(org_id, owner_user_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ws_owner_state ON workspaces(owner_user_id, state);
CREATE INDEX IF NOT EXISTS idx_ws_org_state ON workspaces(org_id, state);

CREATE TABLE IF NOT EXISTS workspace_events (
  seq bigserial PRIMARY KEY,
  id text NOT NULL UNIQUE,
  org_id text NOT NULL,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  type text NOT NULL,
  from_state text,
  to_state text,
  reason text,
  message text,
  actor_type text NOT NULL DEFAULT 'user',
  actor_id text,
  metadata jsonb,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wse_ws_seq ON workspace_events(workspace_id, seq);

CREATE TABLE IF NOT EXISTS model_providers (
  id text PRIMARY KEY,
  org_id text REFERENCES orgs(id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('openai_compatible','azure','anthropic','google','bedrock','custom')),
  base_url text NOT NULL,
  region text,
  credential_ref text,
  enabled integer NOT NULL DEFAULT 1,
  health text NOT NULL DEFAULT 'unknown' CHECK (health IN ('healthy','degraded','down','unknown')),
  last_check_at bigint,
  settings jsonb,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_provider_org_name ON model_providers(COALESCE(org_id,''), name);

CREATE TABLE IF NOT EXISTS models (
  id text PRIMARY KEY,
  org_id text REFERENCES orgs(id) ON DELETE CASCADE,
  provider_id text NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
  provider_model_id text NOT NULL,
  display_name text NOT NULL,
  litellm_alias text NOT NULL UNIQUE,
  context_window bigint NOT NULL DEFAULT 0,
  max_output bigint NOT NULL DEFAULT 0,
  capabilities jsonb NOT NULL DEFAULT '[]'::jsonb,
  input_price_per_1m numeric(18,6),
  output_price_per_1m numeric(18,6),
  enabled integer NOT NULL DEFAULT 1,
  health text NOT NULL DEFAULT 'unknown' CHECK (health IN ('healthy','degraded','down','unknown')),
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_models_provider ON models(provider_id);
CREATE INDEX IF NOT EXISTS idx_models_enabled ON models(enabled);

CREATE TABLE IF NOT EXISTS model_policies (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text,
  default_model_id text,
  is_default integer NOT NULL DEFAULT 0,
  enforcement text NOT NULL DEFAULT 'enforce',
  cost_budget_usd numeric(18,6),
  version integer NOT NULL DEFAULT 1,
  created_by text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (org_id, name)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_policy_default ON model_policies(org_id) WHERE is_default = 1 AND enforcement <> 'off';

CREATE TABLE IF NOT EXISTS model_policy_rules (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  policy_id text NOT NULL REFERENCES model_policies(id) ON DELETE CASCADE,
  effect text NOT NULL CHECK (effect IN ('allow','deny')),
  subject_type text NOT NULL CHECK (subject_type IN ('user','team','role','org')),
  subject_id text,
  subject_role text,
  model_id text,
  provider_id text,
  limits jsonb,
  priority integer NOT NULL DEFAULT 100,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_policy_rules ON model_policy_rules(policy_id, priority);

CREATE TABLE IF NOT EXISTS litellm_keys (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  key_fingerprint text NOT NULL UNIQUE,
  key_alias text NOT NULL,
  budget_usd numeric(18,6),
  rpm_limit integer,
  tpm_limit integer,
  models jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'active',
  rotated_from text,
  expires_at bigint,
  created_at bigint NOT NULL,
  revoked_at bigint
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_litellm_ws_active ON litellm_keys(workspace_id) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS audit_logs (
  id text PRIMARY KEY,
  org_id text,
  actor_type text NOT NULL CHECK (actor_type IN ('user','service','system')),
  actor_id text,
  actor_ip text,
  user_agent text,
  action text NOT NULL,
  resource_type text NOT NULL,
  resource_id text,
  outcome text NOT NULL CHECK (outcome IN ('success','denied','error')),
  detail jsonb,
  request_id text,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_org_time ON audit_logs(org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS usage_records (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  user_id text,
  workspace_id text,
  api_key_id text,
  provider_id text,
  model_id text,
  litellm_alias text,
  request_id text NOT NULL UNIQUE,
  tokens_input bigint NOT NULL DEFAULT 0,
  tokens_output bigint NOT NULL DEFAULT 0,
  tokens_reasoning bigint NOT NULL DEFAULT 0,
  tokens_cache_read bigint NOT NULL DEFAULT 0,
  tokens_cache_write bigint NOT NULL DEFAULT 0,
  cost_usd numeric(18,6) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'USD',
  latency_ms bigint,
  status text NOT NULL DEFAULT 'success',
  error_code text,
  occurred_at bigint NOT NULL,
  ingested_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_org_time ON usage_records(org_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key text PRIMARY KEY,
  org_id text NOT NULL,
  user_id text NOT NULL,
  request_hash text NOT NULL,
  status_code integer NOT NULL,
  response jsonb,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_idem_expires ON idempotency_keys(expires_at);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version text PRIMARY KEY,
  applied_at bigint NOT NULL
);
