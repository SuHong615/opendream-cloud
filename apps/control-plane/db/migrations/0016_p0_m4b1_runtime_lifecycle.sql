-- 0016_p0_m4b1_runtime_lifecycle.sql — SQLite test parity for runtime quota and lifecycle.
ALTER TABLE workspaces ADD COLUMN snapshot_confirmed INTEGER NOT NULL DEFAULT 0;

ALTER TABLE org_quotas ADD COLUMN vcpu INTEGER NOT NULL DEFAULT 12;
ALTER TABLE org_quotas ADD COLUMN memory_mb INTEGER NOT NULL DEFAULT 24576;
ALTER TABLE org_quotas ADD COLUMN pvc_count INTEGER NOT NULL DEFAULT 4;
ALTER TABLE org_quotas ADD COLUMN storage_gb INTEGER NOT NULL DEFAULT 80;

ALTER TABLE team_quotas ADD COLUMN vcpu INTEGER NOT NULL DEFAULT 12;
ALTER TABLE team_quotas ADD COLUMN memory_mb INTEGER NOT NULL DEFAULT 24576;
ALTER TABLE team_quotas ADD COLUMN pvc_count INTEGER NOT NULL DEFAULT 4;
ALTER TABLE team_quotas ADD COLUMN storage_gb INTEGER NOT NULL DEFAULT 80;

-- Runtime work markers. A destroy request must not remove a workspace while a task is active.
CREATE TABLE IF NOT EXISTS workspace_tasks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','canceled')),
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workspace_tasks_org_workspace_status
  ON workspace_tasks(org_id, workspace_id, status);
CREATE INDEX IF NOT EXISTS idx_workspace_tasks_org_status
  ON workspace_tasks(org_id, status);
