-- 0004_mcp_policy_constraints.sql — PostgreSQL translation of db/migrations/0004_mcp_policy_constraints.sql.
ALTER TABLE mcp_tool_policies ADD COLUMN IF NOT EXISTS constraints jsonb;
ALTER TABLE mcp_tool_policies ADD COLUMN IF NOT EXISTS require_explicit_allow integer NOT NULL DEFAULT 1;
