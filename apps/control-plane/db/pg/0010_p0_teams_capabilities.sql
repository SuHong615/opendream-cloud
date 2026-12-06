-- 0010_p0_teams_capabilities.sql — P0-M1 Team / capability catalog / session / approval modeling.
--
-- Frozen decisions (v1.1):
--   * Team is a mandatory P0 object but is NOT a security boundary. Isolation is enforced by
--     application ACLs plus composite foreign keys `(team_id, org_id) -> teams(id, org_id)`;
--     there is deliberately no second RLS layer for teams.
--   * `orgs` is the Tenant; all tenant tables keep `org_id`.
--   * Tenant business rows may reference a team, initially nullable so the backfill can run online.
--   * Unified capability catalog: `capabilities` (definitions) + `capability_grants` (grants).
--     Satellite centers attach with `(capability_id, capability_version)`; M1 only creates the
--     tables/repository CRUD and does not wire centers yet.

CREATE TABLE IF NOT EXISTS teams (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  slug text NOT NULL,
  name text NOT NULL,
  description text,
  is_default boolean NOT NULL DEFAULT false,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (org_id, slug),
  -- Composite FK target used by tenant tables: (team_id, org_id).
  UNIQUE (id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_teams_org ON teams(org_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_teams_one_default ON teams(org_id) WHERE is_default;

CREATE TABLE IF NOT EXISTS team_members (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  team_id text NOT NULL,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('team_admin','lead','member','viewer')),
  created_at bigint NOT NULL,
  UNIQUE (team_id, user_id),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_team_members_user ON team_members(user_id);

CREATE TABLE IF NOT EXISTS team_quotas (
  team_id text PRIMARY KEY,
  org_id text NOT NULL,
  workspaces integer NOT NULL DEFAULT 10,
  members integer NOT NULL DEFAULT 50,
  budget_usd numeric(18,6) NOT NULL DEFAULT 100,
  mcp_servers integer NOT NULL DEFAULT 20,
  updated_at bigint NOT NULL DEFAULT 0,
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS team_policies (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  team_id text NOT NULL,
  name text NOT NULL,
  description text,
  enforcement text NOT NULL DEFAULT 'enforce',
  settings jsonb,
  enabled boolean NOT NULL DEFAULT true,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (team_id, name),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_team_policies_org ON team_policies(org_id);

CREATE TABLE IF NOT EXISTS roles (
  id text PRIMARY KEY,
  org_id text REFERENCES orgs(id) ON DELETE CASCADE,
  key text NOT NULL,
  name text NOT NULL,
  description text,
  is_system boolean NOT NULL DEFAULT false,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
-- COALESCE keeps the platform defaults (org_id NULL) globally unique per key.
CREATE UNIQUE INDEX IF NOT EXISTS uq_roles_org_key ON roles(COALESCE(org_id,''), key);

CREATE TABLE IF NOT EXISTS role_permissions (
  id text PRIMARY KEY,
  role_id text NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission text NOT NULL,
  created_at bigint NOT NULL,
  UNIQUE (role_id, permission)
);

CREATE TABLE IF NOT EXISTS sessions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token text,
  user_agent text,
  ip text,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  last_seen_at bigint,
  revoked_at bigint
);
CREATE INDEX IF NOT EXISTS idx_sessions_org ON sessions(org_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, expires_at);

CREATE TABLE IF NOT EXISTS capabilities (
  id text PRIMARY KEY,
  org_id text REFERENCES orgs(id) ON DELETE CASCADE,
  team_id text,
  key text NOT NULL,
  name text NOT NULL,
  description text,
  category text NOT NULL DEFAULT 'general',
  version text NOT NULL DEFAULT '1',
  schema jsonb,
  enabled boolean NOT NULL DEFAULT true,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  -- Composite key used by satellite centers: (capability_id, capability_version).
  UNIQUE (id, version),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_capabilities_org_key ON capabilities(COALESCE(org_id,''), key, version);
CREATE INDEX IF NOT EXISTS idx_capabilities_category ON capabilities(category, enabled);

CREATE TABLE IF NOT EXISTS capability_grants (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  team_id text,
  capability_id text NOT NULL,
  capability_version text NOT NULL,
  subject_type text NOT NULL DEFAULT 'org' CHECK (subject_type IN ('org','team','role','user')),
  subject_id text,
  granted_by text,
  expires_at bigint,
  created_at bigint NOT NULL,
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id),
  FOREIGN KEY (capability_id, capability_version) REFERENCES capabilities(id, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_capability_grants
  ON capability_grants(org_id, capability_id, capability_version, subject_type, COALESCE(subject_id,''));
CREATE INDEX IF NOT EXISTS idx_capability_grants_org ON capability_grants(org_id, capability_id);

CREATE TABLE IF NOT EXISTS approvals (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  team_id text,
  subject_type text NOT NULL,
  subject_id text,
  action text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','canceled','expired')),
  requested_by text,
  decided_by text,
  comment text,
  metadata jsonb,
  created_at bigint NOT NULL,
  decided_at bigint,
  expires_at bigint,
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_approvals_org_status ON approvals(org_id, status, created_at DESC);

-- ---------------------------------------------------------------------------
-- team_id on tenant business tables (nullable first; backfill fills the default team).
-- Composite FK prevents writing a team from another org into an org-scoped row.
-- ---------------------------------------------------------------------------
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS team_id text;
ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS team_id text;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS team_id text;
ALTER TABLE model_policies ADD COLUMN IF NOT EXISTS team_id text;
ALTER TABLE model_providers ADD COLUMN IF NOT EXISTS team_id text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_workspaces_team') THEN
    ALTER TABLE workspaces ADD CONSTRAINT fk_workspaces_team
      FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_usage_records_team') THEN
    ALTER TABLE usage_records ADD CONSTRAINT fk_usage_records_team
      FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_api_keys_team') THEN
    ALTER TABLE api_keys ADD CONSTRAINT fk_api_keys_team
      FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_model_policies_team') THEN
    ALTER TABLE model_policies ADD CONSTRAINT fk_model_policies_team
      FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_model_providers_team') THEN
    ALTER TABLE model_providers ADD CONSTRAINT fk_model_providers_team
      FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_workspaces_team ON workspaces(org_id, team_id);
CREATE INDEX IF NOT EXISTS idx_usage_team ON usage_records(org_id, team_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_api_keys_team ON api_keys(org_id, team_id);
CREATE INDEX IF NOT EXISTS idx_model_policies_team ON model_policies(org_id, team_id);

-- Platform role defaults (org_id NULL) so a fresh install has a usable RBAC catalogue.
INSERT INTO roles (id, org_id, key, name, description, is_system, created_at, updated_at)
VALUES
  ('role-system-owner', NULL, 'owner', 'Owner', 'platform default role', true, 1794096000000, 1794096000000),
  ('role-system-admin', NULL, 'admin', 'Admin', 'platform default role', true, 1794096000000, 1794096000000),
  ('role-system-member', NULL, 'member', 'Member', 'platform default role', true, 1794096000000, 1794096000000),
  ('role-system-viewer', NULL, 'viewer', 'Viewer', 'platform default role', true, 1794096000000, 1794096000000)
ON CONFLICT (id) DO NOTHING;
