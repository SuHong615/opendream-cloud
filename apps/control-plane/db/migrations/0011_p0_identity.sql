-- SQLite test-only parity for P0-M2 identity/authorization.
-- Production never runs this adapter; it exists so the route/unit suite can exercise OIDC
-- mapping, JIT, SCIM, sessions, teams and the permission matrix without PostgreSQL.
-- SQLite has no RLS; tenant isolation is enforced by the repository/service predicates.

-- The composite FK below needs a parent unique key on (id, org_id); the PG schema has it,
-- the SQLite M1 table only has (org_id, slug), so add the matching unique index first.
CREATE UNIQUE INDEX IF NOT EXISTS uq_teams_id_org ON teams(id, org_id);

-- Extend membership roles. SQLite cannot alter a CHECK constraint in place, so rebuild the
-- table (nothing references memberships, so a plain drop/recreate keeps FKs valid).
CREATE TABLE IF NOT EXISTS memberships_m2 (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','member','viewer','org_admin','team_admin','builder','operator','auditor')),
  status TEXT NOT NULL DEFAULT 'active',
  invited_by TEXT,
  invited_at INTEGER,
  joined_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (org_id, user_id)
);
INSERT OR IGNORE INTO memberships_m2 (id, org_id, user_id, role, status, invited_by, invited_at, joined_at, created_at)
  SELECT id, org_id, user_id, role, status, invited_by, invited_at, joined_at, created_at FROM memberships;
DROP TABLE memberships;
ALTER TABLE memberships_m2 RENAME TO memberships;
CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships(user_id, status);
CREATE INDEX IF NOT EXISTS idx_memberships_org_role ON memberships(org_id, role);

CREATE TABLE IF NOT EXISTS org_domains (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  domain TEXT NOT NULL UNIQUE,
  verified_at INTEGER,
  verification_token TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_org_domains_org ON org_domains(org_id);

CREATE TABLE IF NOT EXISTS org_idp_configs (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_secret_ref TEXT,
  scopes TEXT NOT NULL DEFAULT 'openid profile email',
  group_claim TEXT NOT NULL DEFAULT 'groups',
  jit_enabled INTEGER NOT NULL DEFAULT 1,
  scim_only INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS group_role_map (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  idp_group TEXT NOT NULL,
  team_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('org_admin','team_admin','builder','operator','viewer','auditor')),
  created_at INTEGER NOT NULL,
  UNIQUE (org_id, idp_group),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_group_role_map_org ON group_role_map(org_id);

CREATE TABLE IF NOT EXISTS scim_tokens (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  label TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_scim_tokens_org ON scim_tokens(org_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_scim_tokens_hash ON scim_tokens(token_hash);

CREATE TABLE IF NOT EXISTS resource_acls (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('user','team','role','org')),
  subject_id TEXT,
  actions TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_resource_acls
  ON resource_acls(org_id, resource_type, resource_id, subject_type, ifnull(subject_id, ''));
CREATE INDEX IF NOT EXISTS idx_resource_acls_resource ON resource_acls(org_id, resource_type, resource_id);

INSERT INTO roles (id, org_id, key, name, description, is_system, created_at, updated_at)
VALUES
  ('role-system-org_admin', NULL, 'org_admin', 'Organization Admin', 'tenant super-user', 1, 1794096000000, 1794096000000),
  ('role-system-team_admin', NULL, 'team_admin', 'Team Admin', 'manages own teams and members', 1, 1794096000000, 1794096000000),
  ('role-system-builder', NULL, 'builder', 'Builder', 'drafts and submits changes for review', 1, 1794096000000, 1794096000000),
  ('role-system-operator', NULL, 'operator', 'Operator', 'publishes / starts / stops / rolls back approved versions', 1, 1794096000000, 1794096000000),
  ('role-system-viewer', NULL, 'viewer', 'Viewer', 'read-only org member', 1, 1794096000000, 1794096000000),
  ('role-system-auditor', NULL, 'auditor', 'Auditor', 'reads audit and usage, never workspace content', 1, 1794096000000, 1794096000000)
ON CONFLICT (id) DO NOTHING;

INSERT INTO role_permissions (id, role_id, permission, created_at)
WITH p(role_key, permission) AS (VALUES
  ('org_admin', 'org.read'),
  ('org_admin', 'org.settings.update'),
  ('org_admin', 'org.delete'),
  ('org_admin', 'org.security.read'),
  ('org_admin', 'member.invite'),
  ('org_admin', 'member.remove'),
  ('org_admin', 'role.assign'),
  ('org_admin', 'team.read'),
  ('org_admin', 'team.manage'),
  ('org_admin', 'team.member.manage'),
  ('org_admin', 'workspace.read.self'),
  ('org_admin', 'workspace.read.any'),
  ('org_admin', 'workspace.create'),
  ('org_admin', 'workspace.access'),
  ('org_admin', 'workspace.edit.self'),
  ('org_admin', 'workspace.edit.any'),
  ('org_admin', 'workspace.delete.self'),
  ('org_admin', 'workspace.delete.other'),
  ('org_admin', 'workspace.lifecycle'),
  ('org_admin', 'workspace.publish'),
  ('org_admin', 'apikey.create.self'),
  ('org_admin', 'apikey.manage.other'),
  ('org_admin', 'model.catalog.read'),
  ('org_admin', 'model.catalog.read.all'),
  ('org_admin', 'model.policy.manage'),
  ('org_admin', 'model.budget.manage'),
  ('org_admin', 'model.credential.manage'),
  ('org_admin', 'credential.manage'),
  ('org_admin', 'prompt.edit'),
  ('org_admin', 'prompt.publish'),
  ('org_admin', 'skill.install'),
  ('org_admin', 'skill.publish'),
  ('org_admin', 'mcp.bind'),
  ('org_admin', 'mcp.manage'),
  ('org_admin', 'mcp.submit'),
  ('org_admin', 'mcp.publish'),
  ('org_admin', 'app.create'),
  ('org_admin', 'app.draft'),
  ('org_admin', 'app.submit'),
  ('org_admin', 'app.publish'),
  ('org_admin', 'app.deploy'),
  ('org_admin', 'eval.run'),
  ('org_admin', 'usage.read.self'),
  ('org_admin', 'usage.read.team'),
  ('org_admin', 'usage.read.org'),
  ('org_admin', 'usage.export'),
  ('org_admin', 'audit.read.org'),
  ('org_admin', 'approval.read'),
  ('org_admin', 'approval.decide'),
  ('org_admin', 'idp.manage'),
  ('org_admin', 'scim.manage'),
  ('org_admin', 'domain.manage'),
  ('org_admin', 'capability.manage'),
  ('org_admin', 'quota.manage'),

  ('team_admin', 'org.read'),
  ('team_admin', 'member.invite'),
  ('team_admin', 'team.read'),
  ('team_admin', 'team.manage'),
  ('team_admin', 'team.member.manage'),
  ('team_admin', 'workspace.read.any'),
  ('team_admin', 'workspace.create'),
  ('team_admin', 'workspace.access'),
  ('team_admin', 'workspace.edit.any'),
  ('team_admin', 'workspace.delete.other'),
  ('team_admin', 'workspace.lifecycle'),
  ('team_admin', 'workspace.publish'),
  ('team_admin', 'apikey.create.self'),
  ('team_admin', 'model.catalog.read'),
  ('team_admin', 'model.catalog.read.all'),
  ('team_admin', 'prompt.edit'),
  ('team_admin', 'prompt.publish'),
  ('team_admin', 'skill.install'),
  ('team_admin', 'mcp.bind'),
  ('team_admin', 'mcp.manage'),
  ('team_admin', 'mcp.submit'),
  ('team_admin', 'mcp.publish'),
  ('team_admin', 'app.create'),
  ('team_admin', 'app.draft'),
  ('team_admin', 'app.submit'),
  ('team_admin', 'app.publish'),
  ('team_admin', 'app.deploy'),
  ('team_admin', 'eval.run'),
  ('team_admin', 'usage.read.self'),
  ('team_admin', 'usage.read.team'),
  ('team_admin', 'approval.read'),
  ('team_admin', 'approval.decide'),
  ('team_admin', 'capability.manage'),

  ('builder', 'org.read'),
  ('builder', 'team.read'),
  ('builder', 'workspace.read.self'),
  ('builder', 'workspace.create'),
  ('builder', 'workspace.access'),
  ('builder', 'workspace.edit.self'),
  ('builder', 'apikey.create.self'),
  ('builder', 'model.catalog.read'),
  ('builder', 'prompt.edit'),
  ('builder', 'skill.install'),
  ('builder', 'mcp.bind'),
  ('builder', 'mcp.submit'),
  ('builder', 'app.create'),
  ('builder', 'app.draft'),
  ('builder', 'app.submit'),
  ('builder', 'eval.run'),
  ('builder', 'usage.read.self'),
  ('builder', 'approval.read'),

  ('operator', 'org.read'),
  ('operator', 'team.read'),
  ('operator', 'workspace.read.any'),
  ('operator', 'workspace.access'),
  ('operator', 'workspace.lifecycle'),
  ('operator', 'workspace.publish'),
  ('operator', 'model.catalog.read'),
  ('operator', 'model.catalog.read.all'),
  ('operator', 'skill.install'),
  ('operator', 'mcp.bind'),
  ('operator', 'mcp.publish'),
  ('operator', 'app.publish'),
  ('operator', 'app.deploy'),
  ('operator', 'eval.run'),
  ('operator', 'usage.read.self'),
  ('operator', 'approval.read'),

  ('viewer', 'org.read'),
  ('viewer', 'team.read'),
  ('viewer', 'workspace.read.self'),
  ('viewer', 'usage.read.self'),

  ('auditor', 'org.read'),
  ('auditor', 'team.read'),
  ('auditor', 'org.security.read'),
  ('auditor', 'audit.read.org'),
  ('auditor', 'usage.read.org'),
  ('auditor', 'usage.export'),
  ('auditor', 'approval.read')
)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r JOIN p ON p.role_key = r.key
WHERE r.org_id IS NULL
ON CONFLICT (role_id, permission) DO NOTHING;
