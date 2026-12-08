-- P0-M4b2a SQLite test parity: applications, releases, runtime profiles, deployments,
-- deployment events and app entitlements. SQLite has no RLS; every repository lookup is org-scoped.

ALTER TABLE org_quotas ADD COLUMN apps INTEGER NOT NULL DEFAULT 20;
ALTER TABLE org_quotas ADD COLUMN deployments INTEGER NOT NULL DEFAULT 20;
ALTER TABLE team_quotas ADD COLUMN apps INTEGER NOT NULL DEFAULT 20;
ALTER TABLE team_quotas ADD COLUMN deployments INTEGER NOT NULL DEFAULT 20;

CREATE UNIQUE INDEX IF NOT EXISTS uq_teams_id_org ON teams(id, org_id);

CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  team_id TEXT NOT NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','building','testing','released','live','suspended','retired')),
  visibility TEXT NOT NULL DEFAULT 'team' CHECK (visibility IN ('private','team','org')),
  owner_user_id TEXT REFERENCES users(id),
  created_by TEXT REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (org_id, slug),
  UNIQUE (id, org_id),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_applications_org_status ON applications(org_id, status);
CREATE INDEX IF NOT EXISTS idx_applications_org_team_status ON applications(org_id, team_id, status);

CREATE TABLE IF NOT EXISTS releases (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  team_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('employee','application','workflow','legion')),
  resource_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  content_hash TEXT NOT NULL,
  manifest TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','building','testing','evaluated','published','deprecated')),
  idempotency_key TEXT,
  idempotency_hash TEXT,
  created_by TEXT REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deprecated_at INTEGER,
  UNIQUE (org_id, kind, resource_id, version),
  UNIQUE (id, org_id),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_releases_idempotency
  ON releases(org_id, kind, resource_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_releases_org_status ON releases(org_id, status);
CREATE INDEX IF NOT EXISTS idx_releases_resource ON releases(org_id, kind, resource_id, version DESC);

CREATE TABLE IF NOT EXISTS runtime_profiles (
  id TEXT PRIMARY KEY,
  org_id TEXT REFERENCES orgs(id),
  name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('shared','dedicated')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  resource_spec TEXT NOT NULL,
  image TEXT NOT NULL,
  network_policy_template_ref TEXT NOT NULL,
  storage_spec TEXT NOT NULL DEFAULT '{}',
  quota TEXT NOT NULL DEFAULT '{}',
  security_context TEXT NOT NULL DEFAULT '{}',
  created_by TEXT REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runtime_profiles_org_status ON runtime_profiles(org_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_runtime_profiles_scope_name
  ON runtime_profiles(COALESCE(org_id, '*'), name);

CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  team_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  release_id TEXT NOT NULL,
  runtime_profile_id TEXT NOT NULL REFERENCES runtime_profiles(id),
  mode TEXT NOT NULL CHECK (mode IN ('shared','dedicated')),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','provisioning','deploying','running','degraded','stopped','failed','deleted')),
  url TEXT,
  access_ticket TEXT,
  quota TEXT NOT NULL DEFAULT '{}',
  retention_policy TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT,
  idempotency_hash TEXT,
  failure_reason TEXT,
  created_by TEXT REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  UNIQUE (id, org_id),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id),
  FOREIGN KEY (app_id, org_id) REFERENCES applications(id, org_id),
  FOREIGN KEY (release_id, org_id) REFERENCES releases(id, org_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_deployments_idempotency
  ON deployments(org_id, app_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_deployments_org_status ON deployments(org_id, status);
CREATE INDEX IF NOT EXISTS idx_deployments_org_team_status ON deployments(org_id, team_id, status);
CREATE INDEX IF NOT EXISTS idx_deployments_app ON deployments(org_id, app_id, created_at DESC);

CREATE TABLE IF NOT EXISTS deployment_events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  deployment_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  from_status TEXT,
  to_status TEXT NOT NULL,
  reason TEXT,
  actor_id TEXT REFERENCES users(id),
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  UNIQUE (deployment_id, seq),
  FOREIGN KEY (deployment_id, org_id) REFERENCES deployments(id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_deployment_events_org_created ON deployment_events(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_deployment_events_deployment_seq ON deployment_events(org_id, deployment_id, seq);

CREATE TABLE IF NOT EXISTS app_entitlements (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  team_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','approved','rejected','revoked','expired')),
  support_reason TEXT,
  requested_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_by TEXT REFERENCES users(id),
  revoked_at INTEGER,
  revoke_reason TEXT,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (id, org_id),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id),
  FOREIGN KEY (app_id, org_id) REFERENCES applications(id, org_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_app_entitlements_current
  ON app_entitlements(org_id, user_id, team_id, app_id)
  WHERE state IN ('pending','approved');
CREATE INDEX IF NOT EXISTS idx_app_entitlements_org_state ON app_entitlements(org_id, state);
CREATE INDEX IF NOT EXISTS idx_app_entitlements_org_team_state ON app_entitlements(org_id, team_id, state);
CREATE INDEX IF NOT EXISTS idx_app_entitlements_lookup
  ON app_entitlements(org_id, user_id, team_id, app_id, state);

INSERT OR IGNORE INTO runtime_profiles
  (id, org_id, name, mode, status, resource_spec, image, network_policy_template_ref,
   storage_spec, quota, security_context, created_at, updated_at)
VALUES
  ('00000000-0000-0000-0000-000000000101', NULL, 'shared-default', 'shared', 'active',
   '{"cpu":"1","memory":"1Gi","ephemeralStorage":"2Gi","replicas":1}',
   'ghcr.io/opendream/application-runtime:placeholder', 'shared-default', '{}', '{}', '{}',
   1794096000000, 1794096000000),
  ('00000000-0000-0000-0000-000000000102', NULL, 'dedicated-default', 'dedicated', 'active',
   '{"cpu":"2","memory":"4Gi","ephemeralStorage":"20Gi","replicas":1}',
   'ghcr.io/opendream/application-runtime:placeholder', 'dedicated-default', '{}', '{}', '{}',
   1794096000000, 1794096000000);

CREATE TRIGGER IF NOT EXISTS trg_releases_no_delete
BEFORE DELETE ON releases
BEGIN
  SELECT RAISE(ABORT, 'releases are append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_releases_immutable_update
BEFORE UPDATE ON releases
WHEN OLD.status IN ('published','deprecated')
  AND NOT (
    OLD.status = 'published'
    AND NEW.status = 'deprecated'
    AND NEW.id = OLD.id
    AND NEW.org_id = OLD.org_id
    AND NEW.team_id = OLD.team_id
    AND NEW.kind = OLD.kind
    AND NEW.resource_id = OLD.resource_id
    AND NEW.version = OLD.version
    AND NEW.content_hash = OLD.content_hash
    AND NEW.manifest = OLD.manifest
    AND NEW.idempotency_key IS OLD.idempotency_key
    AND NEW.idempotency_hash IS OLD.idempotency_hash
    AND NEW.created_by IS OLD.created_by
    AND NEW.created_at = OLD.created_at
  )
BEGIN
  SELECT RAISE(ABORT, 'published releases are immutable');
END;

INSERT OR IGNORE INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (SELECT 'org_admin' AS role_key, 'app.read' AS permission
      UNION ALL SELECT 'org_admin', 'app.use'
      UNION ALL SELECT 'org_admin', 'app.create'
      UNION ALL SELECT 'org_admin', 'app.manage'
      UNION ALL SELECT 'org_admin', 'app.publish'
      UNION ALL SELECT 'org_admin', 'app.deploy'
      UNION ALL SELECT 'org_admin', 'app.deployment.read'
      UNION ALL SELECT 'org_admin', 'app.deployment.manage'
      UNION ALL SELECT 'org_admin', 'app.entitlement.read'
      UNION ALL SELECT 'org_admin', 'app.entitlement.apply'
      UNION ALL SELECT 'org_admin', 'app.entitlement.approve'
      UNION ALL SELECT 'org_admin', 'app.entitlement.revoke'
      UNION ALL SELECT 'team_admin', 'app.read'
      UNION ALL SELECT 'team_admin', 'app.use'
      UNION ALL SELECT 'team_admin', 'app.create'
      UNION ALL SELECT 'team_admin', 'app.manage'
      UNION ALL SELECT 'team_admin', 'app.publish'
      UNION ALL SELECT 'team_admin', 'app.deploy'
      UNION ALL SELECT 'team_admin', 'app.deployment.read'
      UNION ALL SELECT 'team_admin', 'app.deployment.manage'
      UNION ALL SELECT 'team_admin', 'app.entitlement.read'
      UNION ALL SELECT 'team_admin', 'app.entitlement.apply'
      UNION ALL SELECT 'team_admin', 'app.entitlement.approve'
      UNION ALL SELECT 'team_admin', 'app.entitlement.revoke'
      UNION ALL SELECT 'builder', 'app.read'
      UNION ALL SELECT 'builder', 'app.use'
      UNION ALL SELECT 'builder', 'app.create'
      UNION ALL SELECT 'builder', 'app.manage'
      UNION ALL SELECT 'builder', 'app.entitlement.read'
      UNION ALL SELECT 'builder', 'app.entitlement.apply'
      UNION ALL SELECT 'operator', 'app.read'
      UNION ALL SELECT 'operator', 'app.use'
      UNION ALL SELECT 'operator', 'app.publish'
      UNION ALL SELECT 'operator', 'app.deploy'
      UNION ALL SELECT 'operator', 'app.deployment.read'
      UNION ALL SELECT 'operator', 'app.deployment.manage'
      UNION ALL SELECT 'viewer', 'app.read'
      UNION ALL SELECT 'viewer', 'app.use'
      UNION ALL SELECT 'viewer', 'app.deployment.read'
      UNION ALL SELECT 'auditor', 'app.read'
      UNION ALL SELECT 'auditor', 'app.deployment.read'
      UNION ALL SELECT 'auditor', 'app.entitlement.read') p ON p.role_key = r.key
WHERE r.org_id IS NULL;
