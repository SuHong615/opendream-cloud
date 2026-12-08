-- 0022_p0_m4c_mcp_gateway.sql — P0-M4c MCP connection / tool / policy / invocation control plane.
--
-- Frozen decisions (see docs/05-delivery/P0-M4C-MCP-GATEWAY.md):
--   * control-plane owns Connection/Tool/Policy/Invocation facts; mcp-hub only executes protocol.
--   * every table carries org_id and FORCE RLS; composite FKs stop cross-tenant references.
--   * auth_secret_ref is a reference only; plaintext secrets never enter this database.
--   * the existing v3 mcp_tool_policies table is extended in place (allow|ask|deny) so the new
--     tool-level policy rows reuse the same history table without breaking M2/M3 callers.
--
-- Idempotent: re-running this file re-applies the same objects.

CREATE TABLE IF NOT EXISTS mcp_connections (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  team_id text,
  name text NOT NULL,
  transport text NOT NULL CHECK (transport IN ('http','sse','stdio')),
  endpoint text,
  auth_secret_ref text,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','disabled','error')),
  created_by text NOT NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (id, org_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_mcp_connections_org_state ON mcp_connections(org_id, state);
CREATE INDEX IF NOT EXISTS idx_mcp_connections_org_team ON mcp_connections(org_id, team_id);

CREATE TABLE IF NOT EXISTS mcp_tools (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  connection_id text NOT NULL,
  name text NOT NULL,
  description text,
  input_schema jsonb NOT NULL DEFAULT '{}'::jsonb,
  access text NOT NULL CHECK (access IN ('read','write')),
  risk text NOT NULL DEFAULT 'medium' CHECK (risk IN ('low','medium','high')),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','disabled')),
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (id, org_id),
  UNIQUE (connection_id, name),
  FOREIGN KEY (connection_id, org_id) REFERENCES mcp_connections(id, org_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_mcp_tools_org_connection ON mcp_tools(org_id, connection_id);
CREATE INDEX IF NOT EXISTS idx_mcp_tools_org_state ON mcp_tools(org_id, state);

-- Extend the v3 tool-policy table with the M4c tool-level columns and the `ask` effect.
ALTER TABLE mcp_tool_policies ADD COLUMN IF NOT EXISTS tool_id text;
ALTER TABLE mcp_tool_policies ADD COLUMN IF NOT EXISTS scope text;
ALTER TABLE mcp_tool_policies ADD COLUMN IF NOT EXISTS reason text;

DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'mcp_tool_policies'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%effect%'
  LOOP
    EXECUTE format('ALTER TABLE mcp_tool_policies DROP CONSTRAINT %I', target.conname);
  END LOOP;
END $$;
ALTER TABLE mcp_tool_policies ADD CONSTRAINT mcp_tool_policies_effect_check
  CHECK (effect IN ('allow','ask','deny'));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'mcp_tool_policies_scope_check'
  ) THEN
    ALTER TABLE mcp_tool_policies ADD CONSTRAINT mcp_tool_policies_scope_check
      CHECK (scope IS NULL OR scope IN ('org','team','role'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'mcp_tool_policies_tool_fk'
  ) THEN
    ALTER TABLE mcp_tool_policies ADD CONSTRAINT mcp_tool_policies_tool_fk
      FOREIGN KEY (tool_id, org_id) REFERENCES mcp_tools(id, org_id) ON DELETE CASCADE;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_mcp_tool_policy_tool
  ON mcp_tool_policies(org_id, tool_id, scope, COALESCE(subject_id, ''))
  WHERE tool_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mcp_tool_policy_tool ON mcp_tool_policies(org_id, tool_id)
  WHERE tool_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS mcp_tool_invocations (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  tool_id text NOT NULL,
  connection_id text NOT NULL,
  principal text NOT NULL,
  status text NOT NULL CHECK (status IN ('allowed','denied','approval_required','error')),
  request_id text,
  latency_ms bigint NOT NULL DEFAULT 0,
  approval_id text,
  created_at bigint NOT NULL,
  UNIQUE (id, org_id),
  FOREIGN KEY (tool_id, org_id) REFERENCES mcp_tools(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (connection_id, org_id) REFERENCES mcp_connections(id, org_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_mcp_tool_invocations_org_time ON mcp_tool_invocations(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mcp_tool_invocations_org_tool ON mcp_tool_invocations(org_id, tool_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON mcp_connections TO opencode_app, opencode_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON mcp_tools TO opencode_app, opencode_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON mcp_tool_policies TO opencode_app, opencode_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON mcp_tool_invocations TO opencode_app, opencode_platform;

ALTER TABLE mcp_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_connections FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON mcp_connections;
CREATE POLICY tenant_isolation ON mcp_connections FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

ALTER TABLE mcp_tools ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_tools FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON mcp_tools;
CREATE POLICY tenant_isolation ON mcp_tools FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

ALTER TABLE mcp_tool_invocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_tool_invocations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON mcp_tool_invocations;
CREATE POLICY tenant_isolation ON mcp_tool_invocations FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

COMMENT ON TABLE mcp_connections IS 'P0-M4c MCP connections; auth_secret_ref is a reference, never a plaintext secret.';
COMMENT ON TABLE mcp_tools IS 'P0-M4c MCP tool catalogue; access=read|write drives the approval gate.';
COMMENT ON TABLE mcp_tool_invocations IS 'P0-M4c per-call decision/invocation history; written by control-plane only.';

-- P0-M4c permission catalogue deltas (keep in sync with packages/shared/src/permissions.ts).
INSERT INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (VALUES
  ('org_admin', 'mcp.connection.read'),
  ('org_admin', 'mcp.connection.manage'),
  ('org_admin', 'mcp.tool.read'),
  ('org_admin', 'mcp.tool.use'),
  ('org_admin', 'mcp.tool.approve'),
  ('org_admin', 'mcp.policy.manage'),
  ('team_admin', 'mcp.connection.read'),
  ('team_admin', 'mcp.tool.read'),
  ('team_admin', 'mcp.tool.use'),
  ('team_admin', 'mcp.tool.approve'),
  ('builder', 'mcp.connection.read'),
  ('builder', 'mcp.tool.read'),
  ('builder', 'mcp.tool.use'),
  ('viewer', 'mcp.tool.read'),
  ('auditor', 'mcp.connection.read'),
  ('auditor', 'mcp.tool.read')
) AS p(role_key, permission) ON p.role_key = r.key
WHERE r.org_id IS NULL
ON CONFLICT (role_id, permission) DO NOTHING;
