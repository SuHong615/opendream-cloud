-- 0013_p0_m3_capability.sql — P0-M3 unified capability catalogue, grants, team-scoped
-- model policies and usage attribution.
--
-- Frozen decisions (P0-M3):
--   * Capability assets stay in the control-plane for P0: `capabilities` is the catalogue row,
--     `capability_versions` holds immutable content versions. Satellite centers (skill-center /
--     mcp-hub) become the content owners in P1 and pull through the internal changes feed.
--   * Version status machine: draft -> published -> rolled_back. Rollback writes a NEW version
--     number that re-publishes an earlier content hash; version numbers never decrease.
--   * Grants are capability-level (not version-pinned in the active index) with explicit
--     actions; revocation is a soft delete (`revoked_at`) that takes effect immediately.
--   * `outbox_events.seq` gives P1 a monotonic cursor for idempotent incremental pulls.
--   * `model_providers.visibility` makes platform / org / team binding explicit; team-level
--     providers are only visible to that team (org_admin always sees the tenant).
--   * `usage_records.team_id` is backfilled by the M3 backfill scripts, not by this migration.
--
-- Idempotent: re-running this file re-applies the same objects.

-- ---------------------------------------------------------------------------
-- capability_versions: immutable content of a capability definition.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS capability_versions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  capability_id text NOT NULL REFERENCES capabilities(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  content jsonb NOT NULL,
  content_hash text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','rolled_back')),
  created_by text,
  created_at bigint NOT NULL,
  published_at bigint,
  UNIQUE (capability_id, version)
);
CREATE INDEX IF NOT EXISTS idx_capability_versions_org ON capability_versions(org_id, capability_id, version DESC);
CREATE INDEX IF NOT EXISTS idx_capability_versions_status ON capability_versions(org_id, status);

-- ---------------------------------------------------------------------------
-- capabilities: catalogue metadata / lifecycle / visibility.
-- ---------------------------------------------------------------------------
ALTER TABLE capabilities ADD COLUMN IF NOT EXISTS current_version integer;
ALTER TABLE capabilities ADD COLUMN IF NOT EXISTS published_at bigint;
ALTER TABLE capabilities ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'private';
ALTER TABLE capabilities ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';
ALTER TABLE capabilities ADD COLUMN IF NOT EXISTS created_by text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'capabilities_visibility_check') THEN
    ALTER TABLE capabilities ADD CONSTRAINT capabilities_visibility_check
      CHECK (visibility IN ('private','team','org'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'capabilities_status_check') THEN
    ALTER TABLE capabilities ADD CONSTRAINT capabilities_status_check
      CHECK (status IN ('active','deprecated','offline'));
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- capability_grants: explicit subject/action grants with soft revocation.
-- `granted_by` already exists (0010); `actions` defaults to view+use for legacy rows.
-- ---------------------------------------------------------------------------
ALTER TABLE capability_grants ADD COLUMN IF NOT EXISTS actions jsonb NOT NULL DEFAULT '["view","use"]'::jsonb;
ALTER TABLE capability_grants ADD COLUMN IF NOT EXISTS reason text;
ALTER TABLE capability_grants ADD COLUMN IF NOT EXISTS revoked_at bigint;

-- One active grant per (capability, subject); revoked rows stay as history.
DROP INDEX IF EXISTS uq_capability_grants;
CREATE UNIQUE INDEX IF NOT EXISTS uq_capability_grants_active
  ON capability_grants(org_id, capability_id, subject_type, COALESCE(subject_id, ''))
  WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_capability_grants_subject
  ON capability_grants(org_id, subject_type, subject_id)
  WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------------------
-- model_providers: explicit platform / org / team visibility for team-level binding.
-- ---------------------------------------------------------------------------
ALTER TABLE model_providers ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'org';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'model_providers_visibility_check') THEN
    ALTER TABLE model_providers ADD CONSTRAINT model_providers_visibility_check
      CHECK (visibility IN ('platform','org','team'));
  END IF;
END $$;
UPDATE model_providers SET visibility = 'platform' WHERE org_id IS NULL AND visibility <> 'platform';
UPDATE model_providers SET visibility = 'team' WHERE org_id IS NOT NULL AND team_id IS NOT NULL AND visibility = 'org';
CREATE INDEX IF NOT EXISTS idx_model_providers_team ON model_providers(org_id, team_id);

-- ---------------------------------------------------------------------------
-- outbox_events.seq: monotonic cursor for the P1 internal capabilities pull.
-- ---------------------------------------------------------------------------
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS seq bigint;
CREATE SEQUENCE IF NOT EXISTS outbox_events_seq;
ALTER TABLE outbox_events ALTER COLUMN seq SET DEFAULT nextval('outbox_events_seq');
UPDATE outbox_events SET seq = nextval('outbox_events_seq') WHERE seq IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_outbox_events_seq ON outbox_events(seq);

GRANT SELECT, INSERT, UPDATE, DELETE ON capability_versions TO opencode_app, opencode_platform;
GRANT USAGE, SELECT ON SEQUENCE outbox_events_seq TO opencode_app, opencode_platform;

-- ---------------------------------------------------------------------------
-- RLS: capability_versions is a strict tenant table (same policy as 0011 strict set).
-- ---------------------------------------------------------------------------
ALTER TABLE capability_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE capability_versions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON capability_versions;
CREATE POLICY tenant_isolation ON capability_versions FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

COMMENT ON TABLE capability_versions IS
  'P0-M3 immutable capability content versions; strict tenant RLS. P1 satellite centers pull published versions via /internal/capabilities.';
COMMENT ON COLUMN outbox_events.seq IS
  'Monotonic outbox cursor consumed by P1 internal capability-change pulls (idempotent since cursor).';

-- ---------------------------------------------------------------------------
-- P0-M3 permission catalogue deltas. Keep in sync with src/lib/permissions.ts.
-- ---------------------------------------------------------------------------
INSERT INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (VALUES
  ('org_admin', 'capability.read'),
  ('org_admin', 'capability.create'),
  ('org_admin', 'capability.publish'),
  ('org_admin', 'capability.grant'),

  ('team_admin', 'capability.read'),

  ('builder', 'capability.read'),
  ('builder', 'capability.create'),

  ('operator', 'capability.read'),
  ('operator', 'capability.publish'),

  ('viewer', 'capability.read'),
  ('auditor', 'capability.read')
) AS p(role_key, permission) ON p.role_key = r.key
WHERE r.org_id IS NULL
ON CONFLICT (role_id, permission) DO NOTHING;
