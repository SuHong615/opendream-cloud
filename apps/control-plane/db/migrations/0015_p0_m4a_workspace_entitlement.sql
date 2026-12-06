-- P0-M4a SQLite test parity: workspace entitlements and permission keys.
-- SQLite has no RLS; the API and repository still scope every lookup by org_id.
CREATE UNIQUE INDEX IF NOT EXISTS uq_teams_id_org ON teams(id, org_id);

CREATE TABLE IF NOT EXISTS workspace_entitlements (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  team_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','active','revoked')),
  always_on INTEGER NOT NULL DEFAULT 0,
  requested_at INTEGER,
  decided_at INTEGER,
  decided_by TEXT,
  revoked_at INTEGER,
  revoke_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_workspace_entitlements_active_user
  ON workspace_entitlements(org_id, user_id)
  WHERE state <> 'revoked';
CREATE INDEX IF NOT EXISTS idx_workspace_entitlements_org_state
  ON workspace_entitlements(org_id, state);
CREATE INDEX IF NOT EXISTS idx_workspace_entitlements_org_team_state
  ON workspace_entitlements(org_id, team_id, state);

INSERT OR IGNORE INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (SELECT 'org_admin' AS role_key, 'workspace.entitlement.read' AS permission
      UNION ALL SELECT 'org_admin', 'workspace.entitlement.approve'
      UNION ALL SELECT 'org_admin', 'workspace.entitlement.revoke'
      UNION ALL SELECT 'org_admin', 'workspace.entitlement.always_on'
      UNION ALL SELECT 'org_admin', 'capability.use'
      UNION ALL SELECT 'team_admin', 'workspace.entitlement.read'
      UNION ALL SELECT 'team_admin', 'workspace.entitlement.approve'
      UNION ALL SELECT 'team_admin', 'workspace.entitlement.revoke'
      UNION ALL SELECT 'team_admin', 'capability.use'
      UNION ALL SELECT 'builder', 'workspace.entitlement.read.self'
      UNION ALL SELECT 'builder', 'workspace.entitlement.apply'
      UNION ALL SELECT 'builder', 'capability.use'
      UNION ALL SELECT 'operator', 'capability.use'
      UNION ALL SELECT 'auditor', 'workspace.entitlement.read') p ON p.role_key = r.key
WHERE r.org_id IS NULL;
