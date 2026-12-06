-- P0-M4a: workspace entitlements and permission keys.
-- Entitlements are user-scoped grants attached to a team. They are independent of the caller's
-- role (org/team admins manage them but do not receive a personal workspace automatically).
CREATE TABLE IF NOT EXISTS workspace_entitlements (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('pending','active','revoked')),
  always_on boolean NOT NULL DEFAULT false,
  requested_at bigint,
  decided_at bigint,
  decided_by text,
  revoked_at bigint,
  revoke_reason text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id)
);

-- A user has at most one non-revoked entitlement per tenant. Revoked rows remain as history.
CREATE UNIQUE INDEX IF NOT EXISTS uq_workspace_entitlements_active_user
  ON workspace_entitlements(org_id, user_id)
  WHERE state <> 'revoked';
CREATE INDEX IF NOT EXISTS idx_workspace_entitlements_org_state
  ON workspace_entitlements(org_id, state);
CREATE INDEX IF NOT EXISTS idx_workspace_entitlements_org_team_state
  ON workspace_entitlements(org_id, team_id, state);

ALTER TABLE workspace_entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_entitlements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON workspace_entitlements;
CREATE POLICY tenant_isolation ON workspace_entitlements FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE ON workspace_entitlements TO opencode_app, opencode_platform;

-- Permission catalogue deltas. Keep in sync with packages/shared/src/permissions.ts.
INSERT INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (VALUES
  ('org_admin', 'workspace.entitlement.read'),
  ('org_admin', 'workspace.entitlement.approve'),
  ('org_admin', 'workspace.entitlement.revoke'),
  ('org_admin', 'workspace.entitlement.always_on'),
  ('org_admin', 'capability.use'),

  ('team_admin', 'workspace.entitlement.read'),
  ('team_admin', 'workspace.entitlement.approve'),
  ('team_admin', 'workspace.entitlement.revoke'),
  ('team_admin', 'capability.use'),

  ('builder', 'workspace.entitlement.read.self'),
  ('builder', 'workspace.entitlement.apply'),
  ('builder', 'capability.use'),

  ('operator', 'capability.use'),

  ('auditor', 'workspace.entitlement.read')
) AS p(role_key, permission) ON p.role_key = r.key
WHERE r.org_id IS NULL
ON CONFLICT (role_id, permission) DO NOTHING;
