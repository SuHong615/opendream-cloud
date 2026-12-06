-- 0010_p0_teams_capabilities.sql — SQLite test-only parity for the P0-M1 PG schema.
-- Production never runs this adapter; it exists so the existing route/unit suite can exercise
-- Team creation, default-team enrollment and the capability repository without PostgreSQL.
-- Team is NOT a security boundary: SQLite has no RLS and test isolation is enforced by ACLs.

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (org_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_teams_org ON teams(org_id);

CREATE TABLE IF NOT EXISTS team_members (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  team_id TEXT NOT NULL REFERENCES teams(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('team_admin','lead','member','viewer')),
  created_at INTEGER NOT NULL,
  UNIQUE (team_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_team_members_user ON team_members(user_id);

CREATE TABLE IF NOT EXISTS team_quotas (
  team_id TEXT PRIMARY KEY REFERENCES teams(id),
  org_id TEXT NOT NULL,
  workspaces INTEGER NOT NULL DEFAULT 10,
  members INTEGER NOT NULL DEFAULT 50,
  budget_usd REAL NOT NULL DEFAULT 100,
  mcp_servers INTEGER NOT NULL DEFAULT 20,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS team_policies (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  team_id TEXT NOT NULL REFERENCES teams(id),
  name TEXT NOT NULL,
  description TEXT,
  enforcement TEXT NOT NULL DEFAULT 'enforce',
  settings TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (team_id, name)
);

CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  org_id TEXT REFERENCES orgs(id),
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  is_system INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_roles_org_key ON roles(ifnull(org_id,''), key);

CREATE TABLE IF NOT EXISTS role_permissions (
  id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (role_id, permission)
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  csrf_token TEXT,
  user_agent TEXT,
  ip TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_org ON sessions(org_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, expires_at);

CREATE TABLE IF NOT EXISTS capabilities (
  id TEXT PRIMARY KEY,
  org_id TEXT REFERENCES orgs(id),
  team_id TEXT,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  category TEXT NOT NULL DEFAULT 'general',
  version TEXT NOT NULL DEFAULT '1',
  schema TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (id, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_capabilities_org_key ON capabilities(ifnull(org_id,''), key, version);

CREATE TABLE IF NOT EXISTS capability_grants (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  team_id TEXT,
  capability_id TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  subject_type TEXT NOT NULL DEFAULT 'org' CHECK (subject_type IN ('org','team','role','user')),
  subject_id TEXT,
  granted_by TEXT,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (capability_id, capability_version) REFERENCES capabilities(id, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_capability_grants
  ON capability_grants(org_id, capability_id, capability_version, subject_type, ifnull(subject_id,''));

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  team_id TEXT,
  subject_type TEXT NOT NULL,
  subject_id TEXT,
  action TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','canceled','expired')),
  requested_by TEXT,
  decided_by TEXT,
  comment TEXT,
  metadata TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_approvals_org_status ON approvals(org_id, status, created_at);

ALTER TABLE workspaces ADD COLUMN team_id TEXT;
ALTER TABLE usage_records ADD COLUMN team_id TEXT;
ALTER TABLE api_keys ADD COLUMN team_id TEXT;
ALTER TABLE model_policies ADD COLUMN team_id TEXT;
ALTER TABLE model_providers ADD COLUMN team_id TEXT;

CREATE INDEX IF NOT EXISTS idx_workspaces_team ON workspaces(org_id, team_id);
CREATE INDEX IF NOT EXISTS idx_usage_team ON usage_records(org_id, team_id, occurred_at);
