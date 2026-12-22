-- P1 FileSpace / CloudFile minimal core (SQLite test parity; PG counterpart is 0024).
--
-- Frozen decisions:
--   * FileSpace is team-scoped; team is NOT a security boundary, so isolation is org RLS plus
--     a composite FK (team_id, org_id) -> teams(id, org_id) and app-level ACL checks.
--   * CloudFile metadata is stored here; bytes live in object storage referenced by storage_key.
--   * Soft delete: cloud_files.deleted_at and filespaces.deleted_at mark rows deleted without
--     destroying metadata; purgeExpired* removes rows past the space retention window.
--   * path is normalized (no leading/trailing slash, no '..', no '\'); name is the basename.

CREATE TABLE IF NOT EXISTS filespaces (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  retention_days INTEGER NOT NULL DEFAULT 30 CHECK (retention_days >= 1),
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (id, org_id),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_filespaces_org_name_active ON filespaces(org_id, name) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_filespaces_org_team ON filespaces(org_id, team_id);
CREATE INDEX IF NOT EXISTS idx_filespaces_org_deleted ON filespaces(org_id, deleted_at);

CREATE TABLE IF NOT EXISTS cloud_files (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  filespace_id TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  is_dir INTEGER NOT NULL DEFAULT 0 CHECK (is_dir IN (0, 1)),
  content_type TEXT,
  size INTEGER NOT NULL DEFAULT 0 CHECK (size >= 0),
  sha256 TEXT,
  storage_key TEXT,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (id, org_id),
  UNIQUE (org_id, filespace_id, path),
  FOREIGN KEY (filespace_id, org_id) REFERENCES filespaces(id, org_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_cloud_files_space_path ON cloud_files(org_id, filespace_id, path);
CREATE INDEX IF NOT EXISTS idx_cloud_files_space_deleted ON cloud_files(org_id, filespace_id, deleted_at);

INSERT OR IGNORE INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (
  SELECT 'org_admin' AS role_key, 'filespace.read' AS permission
  UNION ALL SELECT 'org_admin', 'filespace.create'
  UNION ALL SELECT 'org_admin', 'filespace.write'
  UNION ALL SELECT 'org_admin', 'filespace.delete'
  UNION ALL SELECT 'team_admin', 'filespace.read'
  UNION ALL SELECT 'team_admin', 'filespace.create'
  UNION ALL SELECT 'team_admin', 'filespace.write'
  UNION ALL SELECT 'team_admin', 'filespace.delete'
  UNION ALL SELECT 'builder', 'filespace.read'
  UNION ALL SELECT 'builder', 'filespace.create'
  UNION ALL SELECT 'builder', 'filespace.write'
  UNION ALL SELECT 'operator', 'filespace.read'
  UNION ALL SELECT 'viewer', 'filespace.read'
  UNION ALL SELECT 'auditor', 'filespace.read'
) AS p ON p.role_key = r.key
WHERE r.org_id IS NULL;
