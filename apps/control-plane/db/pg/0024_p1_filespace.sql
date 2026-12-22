-- 0024_p1_filespace.sql — P1 FileSpace / CloudFile minimal core.
--
-- Frozen decisions (P1):
--   * FileSpace is team-scoped; team is NOT a security boundary, so isolation is org FORCE RLS
--     plus a composite FK (team_id, org_id) -> teams(id, org_id) and app-level ACL checks.
--   * CloudFile metadata lives here; bytes live in object storage referenced by storage_key.
--     The API never returns a fake success for an upload it did not persist to object storage.
--   * Soft delete: cloud_files.deleted_at and filespaces.deleted_at mark rows deleted without
--     destroying metadata; a background purge removes rows past the space retention window.
--   * path is normalized (no leading/trailing slash, no '..', no '\'); name is the basename.
--
-- Idempotent: re-running this file re-applies the same objects.

CREATE TABLE IF NOT EXISTS filespaces (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  team_id text NOT NULL,
  owner_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text,
  retention_days integer NOT NULL DEFAULT 30 CHECK (retention_days >= 1),
  deleted_at bigint,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (id, org_id),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_filespaces_org_name_active ON filespaces(org_id, name) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_filespaces_org_team ON filespaces(org_id, team_id);
CREATE INDEX IF NOT EXISTS idx_filespaces_org_deleted ON filespaces(org_id, deleted_at);

CREATE TABLE IF NOT EXISTS cloud_files (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  filespace_id text NOT NULL,
  path text NOT NULL,
  name text NOT NULL,
  is_dir boolean NOT NULL DEFAULT false,
  content_type text,
  size bigint NOT NULL DEFAULT 0 CHECK (size >= 0),
  sha256 text,
  storage_key text,
  created_by text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  deleted_at bigint,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (id, org_id),
  UNIQUE (org_id, filespace_id, path),
  FOREIGN KEY (filespace_id, org_id) REFERENCES filespaces(id, org_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_cloud_files_space_path ON cloud_files(org_id, filespace_id, path);
CREATE INDEX IF NOT EXISTS idx_cloud_files_space_deleted ON cloud_files(org_id, filespace_id, deleted_at);

ALTER TABLE filespaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE filespaces FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON filespaces;
CREATE POLICY tenant_isolation ON filespaces FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

ALTER TABLE cloud_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_files FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON cloud_files;
CREATE POLICY tenant_isolation ON cloud_files FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE ON filespaces TO opencode_app, opencode_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_files TO opencode_app, opencode_platform;

COMMENT ON TABLE filespaces IS 'P1 team-scoped file space; bytes live in object storage, metadata here.';
COMMENT ON TABLE cloud_files IS 'P1 CloudFile metadata + object-storage reference; soft delete via deleted_at.';

-- P1 filespace permission catalogue deltas (keep in sync with packages/shared/src/permissions.ts).
INSERT INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (VALUES
  ('org_admin','filespace.read'), ('org_admin','filespace.create'),
  ('org_admin','filespace.write'), ('org_admin','filespace.delete'),
  ('team_admin','filespace.read'), ('team_admin','filespace.create'),
  ('team_admin','filespace.write'), ('team_admin','filespace.delete'),
  ('builder','filespace.read'), ('builder','filespace.create'), ('builder','filespace.write'),
  ('operator','filespace.read'),
  ('viewer','filespace.read'),
  ('auditor','filespace.read')
) AS p(role_key, permission) ON p.role_key = r.key
WHERE r.org_id IS NULL
ON CONFLICT (role_id, permission) DO NOTHING;
