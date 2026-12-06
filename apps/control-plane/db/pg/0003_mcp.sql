-- 0003_mcp.sql — PostgreSQL translation of db/migrations/0003_mcp.sql.
-- control-plane remains the only writer of mcp_call_logs.
CREATE TABLE IF NOT EXISTS mcp_tool_policies (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  server_id text NOT NULL,
  tool_name text NOT NULL,
  effect text NOT NULL CHECK (effect IN ('allow','deny')),
  subject_type text NOT NULL DEFAULT 'org' CHECK (subject_type IN ('org','role','user','team')),
  subject_id text,
  subject_role text,
  priority integer NOT NULL DEFAULT 100,
  created_by text NOT NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_mcp_tool_policy
  ON mcp_tool_policies(org_id, server_id, tool_name, subject_type, COALESCE(subject_id, ''), COALESCE(subject_role, ''));
CREATE INDEX IF NOT EXISTS idx_mcp_tool_policy_server ON mcp_tool_policies(org_id, server_id);

CREATE TABLE IF NOT EXISTS mcp_call_logs (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  server_id text NOT NULL,
  version_id text,
  binding_id text NOT NULL,
  workspace_id text,
  app_id text,
  user_id text,
  method text NOT NULL,
  tool_name text NOT NULL,
  status text NOT NULL,
  error_code text,
  latency_ms bigint NOT NULL DEFAULT 0,
  args_hash text NOT NULL,
  cache_hit integer NOT NULL DEFAULT 0,
  trace_id text,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_call_org_time ON mcp_call_logs(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mcp_call_server_time ON mcp_call_logs(server_id, created_at DESC);
