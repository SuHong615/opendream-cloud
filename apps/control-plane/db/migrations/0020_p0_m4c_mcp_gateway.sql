-- P0-M4c MCP connection / tool / policy / invocation control plane (SQLite test parity).
-- The PG counterpart is db/pg/0022_p0_m4c_mcp_gateway.sql.
--
-- Frozen decisions:
--   * control-plane owns Connection/Tool/Policy/Invocation facts; mcp-hub only executes protocol.
--   * every table carries org_id; composite foreign keys stop cross-tenant references.
--   * a connection is org-level when team_id IS NULL, otherwise team-scoped (team is an ACL boundary
--     for invocation, not a second RLS layer).
--   * auth_secret_ref stores a reference only; the plaintext secret never enters this database.
--   * the v3 server-level mcp_tool_policies table is extended in place (allow|ask|deny) so the
--     new tool-level policy rows can reuse the same audit/history table.

CREATE TABLE IF NOT EXISTS mcp_connections (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  team_id TEXT,
  name TEXT NOT NULL,
  transport TEXT NOT NULL CHECK (transport IN ('http','sse','stdio')),
  endpoint TEXT,
  auth_secret_ref TEXT,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','disabled','error')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (id, org_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_mcp_connections_org_state ON mcp_connections(org_id, state);
CREATE INDEX IF NOT EXISTS idx_mcp_connections_org_team ON mcp_connections(org_id, team_id);

CREATE TABLE IF NOT EXISTS mcp_tools (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  input_schema TEXT NOT NULL DEFAULT '{}',
  access TEXT NOT NULL CHECK (access IN ('read','write')),
  risk TEXT NOT NULL DEFAULT 'medium' CHECK (risk IN ('low','medium','high')),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','disabled')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (id, org_id),
  UNIQUE (connection_id, name),
  FOREIGN KEY (connection_id, org_id) REFERENCES mcp_connections(id, org_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_mcp_tools_org_connection ON mcp_tools(org_id, connection_id);
CREATE INDEX IF NOT EXISTS idx_mcp_tools_org_state ON mcp_tools(org_id, state);

-- Rebuild mcp_tool_policies as a superset: the legacy v3 server-level columns stay intact while
-- the M4c tool-level fields (tool_id/scope/reason) and the `ask` effect are added. SQLite cannot
-- alter a CHECK constraint in place, so the table is recreated and old rows are copied verbatim.
CREATE TABLE mcp_tool_policies_next (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  server_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  effect TEXT NOT NULL CHECK (effect IN ('allow','ask','deny')),
  subject_type TEXT NOT NULL DEFAULT 'org' CHECK (subject_type IN ('org','role','user','team')),
  subject_id TEXT,
  subject_role TEXT,
  priority INTEGER NOT NULL DEFAULT 100,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  constraints TEXT,
  require_explicit_allow INTEGER NOT NULL DEFAULT 1,
  tool_id TEXT,
  scope TEXT CHECK (scope IN ('org','team','role')),
  reason TEXT,
  FOREIGN KEY (tool_id, org_id) REFERENCES mcp_tools(id, org_id) ON DELETE CASCADE
);
INSERT INTO mcp_tool_policies_next
  (id, org_id, server_id, tool_name, effect, subject_type, subject_id, subject_role,
   priority, created_by, created_at, updated_at, constraints, require_explicit_allow)
SELECT id, org_id, server_id, tool_name, effect, subject_type, subject_id, subject_role,
       priority, created_by, created_at, updated_at, constraints, require_explicit_allow
FROM mcp_tool_policies;
DROP TABLE mcp_tool_policies;
ALTER TABLE mcp_tool_policies_next RENAME TO mcp_tool_policies;

CREATE UNIQUE INDEX IF NOT EXISTS uq_mcp_tool_policy
  ON mcp_tool_policies(org_id, server_id, tool_name, subject_type, ifnull(subject_id, ''), ifnull(subject_role, ''));
CREATE INDEX IF NOT EXISTS idx_mcp_tool_policy_server ON mcp_tool_policies(org_id, server_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_mcp_tool_policy_tool
  ON mcp_tool_policies(org_id, tool_id, scope, ifnull(subject_id, ''))
  WHERE tool_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mcp_tool_policy_tool ON mcp_tool_policies(org_id, tool_id)
  WHERE tool_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS mcp_tool_invocations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  tool_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('allowed','denied','approval_required','error')),
  request_id TEXT,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  approval_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (id, org_id),
  FOREIGN KEY (tool_id, org_id) REFERENCES mcp_tools(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (connection_id, org_id) REFERENCES mcp_connections(id, org_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_mcp_tool_invocations_org_time ON mcp_tool_invocations(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mcp_tool_invocations_org_tool ON mcp_tool_invocations(org_id, tool_id, created_at DESC);

-- P0-M4c permission catalogue deltas (keep in sync with packages/shared/src/permissions.ts).
INSERT OR IGNORE INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (
  SELECT 'org_admin' AS role_key, 'mcp.connection.read' AS permission
  UNION ALL SELECT 'org_admin', 'mcp.connection.manage'
  UNION ALL SELECT 'org_admin', 'mcp.tool.read'
  UNION ALL SELECT 'org_admin', 'mcp.tool.use'
  UNION ALL SELECT 'org_admin', 'mcp.tool.approve'
  UNION ALL SELECT 'org_admin', 'mcp.policy.manage'
  UNION ALL SELECT 'team_admin', 'mcp.connection.read'
  UNION ALL SELECT 'team_admin', 'mcp.tool.read'
  UNION ALL SELECT 'team_admin', 'mcp.tool.use'
  UNION ALL SELECT 'team_admin', 'mcp.tool.approve'
  UNION ALL SELECT 'builder', 'mcp.connection.read'
  UNION ALL SELECT 'builder', 'mcp.tool.read'
  UNION ALL SELECT 'builder', 'mcp.tool.use'
  UNION ALL SELECT 'viewer', 'mcp.tool.read'
  UNION ALL SELECT 'auditor', 'mcp.connection.read'
  UNION ALL SELECT 'auditor', 'mcp.tool.read'
) AS p ON p.role_key = r.key
WHERE r.org_id IS NULL;
