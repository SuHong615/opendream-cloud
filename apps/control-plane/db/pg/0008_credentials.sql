-- 0008_credentials.sql — PostgreSQL translation of db/migrations/0008_credentials.sql.
CREATE TABLE IF NOT EXISTS credentials (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name text NOT NULL,
  env_key text NOT NULL,
  cipher text NOT NULL,
  description text NOT NULL DEFAULT '',
  created_by text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_credentials_org_key ON credentials (org_id, env_key);
CREATE INDEX IF NOT EXISTS idx_credentials_org ON credentials (org_id, updated_at DESC);
