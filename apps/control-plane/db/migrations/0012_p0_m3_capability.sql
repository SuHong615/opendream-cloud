-- 0012_p0_m3_capability.sql — SQLite test-only parity for the P0-M3 PG migration (0013).
-- Production never runs this adapter; it exists so the unit/route/contract suite can exercise
-- the capability state machine, grants, team-scoped model policies and usage attribution
-- without PostgreSQL. RLS/FK enforcement stays a PostgreSQL-only concern.

-- ---------------------------------------------------------------------------
-- capability_versions
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS capability_versions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  capability_id TEXT NOT NULL REFERENCES capabilities(id),
  version INTEGER NOT NULL CHECK (version > 0),
  content TEXT NOT NULL DEFAULT '{}',
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','rolled_back')),
  created_by TEXT,
  created_at INTEGER NOT NULL,
  published_at INTEGER,
  UNIQUE (capability_id, version)
);
CREATE INDEX IF NOT EXISTS idx_capability_versions_org ON capability_versions(org_id, capability_id, version DESC);
CREATE INDEX IF NOT EXISTS idx_capability_versions_status ON capability_versions(org_id, status);

-- ---------------------------------------------------------------------------
-- capabilities additions
-- ---------------------------------------------------------------------------
ALTER TABLE capabilities ADD COLUMN current_version INTEGER;
ALTER TABLE capabilities ADD COLUMN published_at INTEGER;
ALTER TABLE capabilities ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private';
ALTER TABLE capabilities ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE capabilities ADD COLUMN created_by TEXT;

-- ---------------------------------------------------------------------------
-- capability_grants additions
-- ---------------------------------------------------------------------------
ALTER TABLE capability_grants ADD COLUMN actions TEXT NOT NULL DEFAULT '["view","use"]';
ALTER TABLE capability_grants ADD COLUMN reason TEXT;
ALTER TABLE capability_grants ADD COLUMN revoked_at INTEGER;

DROP INDEX IF EXISTS uq_capability_grants;
CREATE UNIQUE INDEX IF NOT EXISTS uq_capability_grants_active
  ON capability_grants(org_id, capability_id, subject_type, ifnull(subject_id, ''))
  WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_capability_grants_subject
  ON capability_grants(org_id, subject_type, subject_id)
  WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------------------
-- model_providers visibility
-- ---------------------------------------------------------------------------
ALTER TABLE model_providers ADD COLUMN visibility TEXT NOT NULL DEFAULT 'org';
UPDATE model_providers SET visibility = 'platform' WHERE org_id IS NULL AND visibility <> 'platform';
UPDATE model_providers SET visibility = 'team' WHERE org_id IS NOT NULL AND team_id IS NOT NULL AND visibility = 'org';
CREATE INDEX IF NOT EXISTS idx_model_providers_team ON model_providers(org_id, team_id);

-- ---------------------------------------------------------------------------
-- outbox_events.seq (mirrors the PG sequence-backed column with a trigger)
-- ---------------------------------------------------------------------------
ALTER TABLE outbox_events ADD COLUMN seq INTEGER;
CREATE TRIGGER IF NOT EXISTS trg_outbox_events_seq
AFTER INSERT ON outbox_events
WHEN NEW.seq IS NULL
BEGIN
  UPDATE outbox_events
     SET seq = (SELECT COALESCE(MAX(seq), 0) + 1 FROM outbox_events)
   WHERE id = NEW.id;
END;
CREATE UNIQUE INDEX IF NOT EXISTS uq_outbox_events_seq ON outbox_events(seq);

-- ---------------------------------------------------------------------------
-- P0-M3 permission catalogue deltas (mirror of the PG seed).
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (SELECT 'org_admin' AS role_key, 'capability.read' AS permission
      UNION ALL SELECT 'org_admin', 'capability.create'
      UNION ALL SELECT 'org_admin', 'capability.publish'
      UNION ALL SELECT 'org_admin', 'capability.grant'
      UNION ALL SELECT 'team_admin', 'capability.read'
      UNION ALL SELECT 'builder', 'capability.read'
      UNION ALL SELECT 'builder', 'capability.create'
      UNION ALL SELECT 'operator', 'capability.read'
      UNION ALL SELECT 'operator', 'capability.publish'
      UNION ALL SELECT 'viewer', 'capability.read'
      UNION ALL SELECT 'auditor', 'capability.read') p ON p.role_key = r.key
WHERE r.org_id IS NULL;
