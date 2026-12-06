-- 0005_org_quotas.sql — PostgreSQL translation of db/migrations/0005_org_quotas.sql.
CREATE TABLE IF NOT EXISTS org_quotas (
  org_id text PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  workspaces integer NOT NULL DEFAULT 10,
  members integer NOT NULL DEFAULT 50,
  budget_usd numeric(18,6) NOT NULL DEFAULT 100,
  mcp_servers integer NOT NULL DEFAULT 20,
  updated_at bigint NOT NULL DEFAULT 0
);
