-- P0-M4b2a: applications, immutable releases, runtime profiles, deployments and app entitlements.
-- Control-plane only: no Pod or workspace-operator objects are introduced here.

ALTER TABLE org_quotas ADD COLUMN IF NOT EXISTS apps integer NOT NULL DEFAULT 20;
ALTER TABLE org_quotas ADD COLUMN IF NOT EXISTS deployments integer NOT NULL DEFAULT 20;
ALTER TABLE team_quotas ADD COLUMN IF NOT EXISTS apps integer NOT NULL DEFAULT 20;
ALTER TABLE team_quotas ADD COLUMN IF NOT EXISTS deployments integer NOT NULL DEFAULT 20;

CREATE UNIQUE INDEX IF NOT EXISTS uq_teams_id_org ON teams(id, org_id);

CREATE TABLE IF NOT EXISTS applications (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  team_id text NOT NULL,
  name text NOT NULL,
  slug text NOT NULL,
  description text,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','building','testing','released','live','suspended','retired')),
  visibility text NOT NULL DEFAULT 'team' CHECK (visibility IN ('private','team','org')),
  owner_user_id text REFERENCES users(id) ON DELETE SET NULL,
  created_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (org_id, slug),
  UNIQUE (id, org_id),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_applications_org_status ON applications(org_id, status);
CREATE INDEX IF NOT EXISTS idx_applications_org_team_status ON applications(org_id, team_id, status);

CREATE TABLE IF NOT EXISTS releases (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  team_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('employee','application','workflow','legion')),
  resource_id text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  content_hash text NOT NULL,
  manifest jsonb NOT NULL,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','building','testing','evaluated','published','deprecated')),
  idempotency_key text,
  idempotency_hash text,
  created_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  deprecated_at bigint,
  UNIQUE (org_id, kind, resource_id, version),
  UNIQUE (id, org_id),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_releases_idempotency
  ON releases(org_id, kind, resource_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_releases_org_status ON releases(org_id, status);
CREATE INDEX IF NOT EXISTS idx_releases_resource ON releases(org_id, kind, resource_id, version DESC);

CREATE TABLE IF NOT EXISTS runtime_profiles (
  id text PRIMARY KEY,
  org_id text REFERENCES orgs(id) ON DELETE CASCADE,
  name text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('shared','dedicated')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  resource_spec jsonb NOT NULL,
  image text NOT NULL,
  network_policy_template_ref text NOT NULL,
  storage_spec jsonb NOT NULL DEFAULT '{}'::jsonb,
  quota jsonb NOT NULL DEFAULT '{}'::jsonb,
  security_context jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runtime_profiles_org_status ON runtime_profiles(org_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_runtime_profiles_scope_name
  ON runtime_profiles(COALESCE(org_id, '*'), name);

CREATE TABLE IF NOT EXISTS deployments (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  team_id text NOT NULL,
  app_id text NOT NULL,
  release_id text NOT NULL,
  runtime_profile_id text NOT NULL REFERENCES runtime_profiles(id),
  mode text NOT NULL CHECK (mode IN ('shared','dedicated')),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','provisioning','deploying','running','degraded','stopped','failed','deleted')),
  url text,
  access_ticket text,
  quota jsonb NOT NULL DEFAULT '{}'::jsonb,
  retention_policy jsonb NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key text,
  idempotency_hash text,
  failure_reason text,
  created_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  deleted_at bigint,
  UNIQUE (id, org_id),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (app_id, org_id) REFERENCES applications(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (release_id, org_id) REFERENCES releases(id, org_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_deployments_idempotency
  ON deployments(org_id, app_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_deployments_org_status ON deployments(org_id, status);
CREATE INDEX IF NOT EXISTS idx_deployments_org_team_status ON deployments(org_id, team_id, status);
CREATE INDEX IF NOT EXISTS idx_deployments_app ON deployments(org_id, app_id, created_at DESC);

CREATE TABLE IF NOT EXISTS deployment_events (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  deployment_id text NOT NULL,
  seq integer NOT NULL CHECK (seq > 0),
  from_status text,
  to_status text NOT NULL,
  reason text,
  actor_id text REFERENCES users(id) ON DELETE SET NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at bigint NOT NULL,
  UNIQUE (deployment_id, seq),
  FOREIGN KEY (deployment_id, org_id) REFERENCES deployments(id, org_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_deployment_events_org_created ON deployment_events(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_deployment_events_deployment_seq ON deployment_events(org_id, deployment_id, seq);

CREATE TABLE IF NOT EXISTS app_entitlements (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id text NOT NULL,
  app_id text NOT NULL,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','approved','rejected','revoked','expired')),
  support_reason text,
  requested_at bigint NOT NULL,
  decided_at bigint,
  decided_by text REFERENCES users(id) ON DELETE SET NULL,
  revoked_at bigint,
  revoke_reason text,
  expires_at bigint,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (id, org_id),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (app_id, org_id) REFERENCES applications(id, org_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_app_entitlements_current
  ON app_entitlements(org_id, user_id, team_id, app_id)
  WHERE state IN ('pending','approved');
CREATE INDEX IF NOT EXISTS idx_app_entitlements_org_state ON app_entitlements(org_id, state);
CREATE INDEX IF NOT EXISTS idx_app_entitlements_org_team_state ON app_entitlements(org_id, team_id, state);
CREATE INDEX IF NOT EXISTS idx_app_entitlements_lookup
  ON app_entitlements(org_id, user_id, team_id, app_id, state);

ALTER TABLE applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE applications FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON applications;
CREATE POLICY tenant_isolation ON applications FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

ALTER TABLE releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE releases FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON releases;
CREATE POLICY tenant_isolation ON releases FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

ALTER TABLE runtime_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime_profiles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS runtime_profiles_read ON runtime_profiles;
CREATE POLICY runtime_profiles_read ON runtime_profiles FOR SELECT
  USING ((org_id IS NULL AND current_setting('app.org_id', true) <> '')
         OR org_id = NULLIF(current_setting('app.org_id', true), ''));
DROP POLICY IF EXISTS runtime_profiles_tenant_write ON runtime_profiles;
CREATE POLICY runtime_profiles_tenant_write ON runtime_profiles FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

ALTER TABLE deployments ENABLE ROW LEVEL SECURITY;
ALTER TABLE deployments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON deployments;
CREATE POLICY tenant_isolation ON deployments FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

ALTER TABLE deployment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE deployment_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON deployment_events;
CREATE POLICY tenant_isolation ON deployment_events FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

ALTER TABLE app_entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_entitlements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON app_entitlements;
CREATE POLICY tenant_isolation ON app_entitlements FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE ON applications TO opencode_app, opencode_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON releases TO opencode_app, opencode_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON runtime_profiles TO opencode_app, opencode_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON deployments TO opencode_app, opencode_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON deployment_events TO opencode_app, opencode_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON app_entitlements TO opencode_app, opencode_platform;

CREATE OR REPLACE FUNCTION enforce_release_immutability() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'releases are append-only' USING ERRCODE = '55000';
  END IF;
  IF OLD.status IN ('published','deprecated') THEN
    IF OLD.status = 'published'
       AND NEW.status = 'deprecated'
       AND NEW.id = OLD.id
       AND NEW.org_id = OLD.org_id
       AND NEW.team_id = OLD.team_id
       AND NEW.kind = OLD.kind
       AND NEW.resource_id = OLD.resource_id
       AND NEW.version = OLD.version
       AND NEW.content_hash = OLD.content_hash
       AND NEW.manifest = OLD.manifest
       AND NEW.idempotency_key IS NOT DISTINCT FROM OLD.idempotency_key
       AND NEW.idempotency_hash IS NOT DISTINCT FROM OLD.idempotency_hash
       AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
       AND NEW.created_at = OLD.created_at THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'published releases are immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_releases_immutable_update ON releases;
CREATE TRIGGER trg_releases_immutable_update BEFORE UPDATE ON releases
  FOR EACH ROW EXECUTE FUNCTION enforce_release_immutability();
DROP TRIGGER IF EXISTS trg_releases_no_delete ON releases;
CREATE TRIGGER trg_releases_no_delete BEFORE DELETE ON releases
  FOR EACH ROW EXECUTE FUNCTION enforce_release_immutability();

INSERT INTO runtime_profiles
  (id, org_id, name, mode, status, resource_spec, image, network_policy_template_ref,
   storage_spec, quota, security_context, created_at, updated_at)
VALUES
  ('00000000-0000-0000-0000-000000000101', NULL, 'shared-default', 'shared', 'active',
   '{"cpu":"1","memory":"1Gi","ephemeralStorage":"2Gi","replicas":1}'::jsonb,
   'ghcr.io/opendream/application-runtime:placeholder', 'shared-default',
   '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1794096000000, 1794096000000),
  ('00000000-0000-0000-0000-000000000102', NULL, 'dedicated-default', 'dedicated', 'active',
   '{"cpu":"2","memory":"4Gi","ephemeralStorage":"20Gi","replicas":1}'::jsonb,
   'ghcr.io/opendream/application-runtime:placeholder', 'dedicated-default',
   '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1794096000000, 1794096000000)
ON CONFLICT (id) DO NOTHING;

INSERT INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (VALUES
  ('org_admin', 'app.read'), ('org_admin', 'app.use'), ('org_admin', 'app.create'),
  ('org_admin', 'app.manage'), ('org_admin', 'app.publish'), ('org_admin', 'app.deploy'),
  ('org_admin', 'app.deployment.read'), ('org_admin', 'app.deployment.manage'),
  ('org_admin', 'app.entitlement.read'), ('org_admin', 'app.entitlement.apply'),
  ('org_admin', 'app.entitlement.approve'), ('org_admin', 'app.entitlement.revoke'),

  ('team_admin', 'app.read'), ('team_admin', 'app.use'), ('team_admin', 'app.create'),
  ('team_admin', 'app.manage'), ('team_admin', 'app.publish'), ('team_admin', 'app.deploy'),
  ('team_admin', 'app.deployment.read'), ('team_admin', 'app.deployment.manage'),
  ('team_admin', 'app.entitlement.read'), ('team_admin', 'app.entitlement.apply'),
  ('team_admin', 'app.entitlement.approve'), ('team_admin', 'app.entitlement.revoke'),

  ('builder', 'app.read'), ('builder', 'app.use'), ('builder', 'app.create'), ('builder', 'app.manage'),
  ('builder', 'app.entitlement.read'), ('builder', 'app.entitlement.apply'),

  ('operator', 'app.read'), ('operator', 'app.use'), ('operator', 'app.publish'), ('operator', 'app.deploy'),
  ('operator', 'app.deployment.read'),
  ('operator', 'app.deployment.manage'),

  ('viewer', 'app.read'), ('viewer', 'app.use'), ('viewer', 'app.deployment.read'),

  ('auditor', 'app.read'), ('auditor', 'app.deployment.read'), ('auditor', 'app.entitlement.read')
) AS p(role_key, permission) ON p.role_key = r.key
WHERE r.org_id IS NULL
ON CONFLICT (role_id, permission) DO NOTHING;
