-- 0019_p0_m4b1_runtime_lifecycle.sql — runtime quota and workspace lifecycle parity.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS snapshot_confirmed boolean NOT NULL DEFAULT false;

ALTER TABLE org_quotas ADD COLUMN IF NOT EXISTS vcpu integer NOT NULL DEFAULT 12;
ALTER TABLE org_quotas ADD COLUMN IF NOT EXISTS memory_mb integer NOT NULL DEFAULT 24576;
ALTER TABLE org_quotas ADD COLUMN IF NOT EXISTS pvc_count integer NOT NULL DEFAULT 4;
ALTER TABLE org_quotas ADD COLUMN IF NOT EXISTS storage_gb integer NOT NULL DEFAULT 80;

ALTER TABLE team_quotas ADD COLUMN IF NOT EXISTS vcpu integer NOT NULL DEFAULT 12;
ALTER TABLE team_quotas ADD COLUMN IF NOT EXISTS memory_mb integer NOT NULL DEFAULT 24576;
ALTER TABLE team_quotas ADD COLUMN IF NOT EXISTS pvc_count integer NOT NULL DEFAULT 4;
ALTER TABLE team_quotas ADD COLUMN IF NOT EXISTS storage_gb integer NOT NULL DEFAULT 80;

CREATE TABLE IF NOT EXISTS workspace_tasks (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('queued','running','succeeded','failed','canceled')),
  title text NOT NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workspace_tasks_org_workspace_status
  ON workspace_tasks(org_id, workspace_id, status);
CREATE INDEX IF NOT EXISTS idx_workspace_tasks_org_status
  ON workspace_tasks(org_id, status);

ALTER TABLE workspace_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_tasks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON workspace_tasks;
CREATE POLICY tenant_isolation ON workspace_tasks FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE ON workspace_tasks TO opencode_app, opencode_platform;
