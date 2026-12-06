-- 0007_desktop.sql — PostgreSQL translation of db/migrations/0007_desktop.sql.
CREATE TABLE IF NOT EXISTS desktop_pairings (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  code_hash text NOT NULL,
  expires_at bigint NOT NULL,
  used_at bigint,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_desktop_pairings_expiry ON desktop_pairings (expires_at);

CREATE TABLE IF NOT EXISTS desktop_devices (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  name text NOT NULL,
  platform text NOT NULL DEFAULT '',
  token_hash text NOT NULL UNIQUE,
  last_seen_at bigint,
  revoked_at bigint,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_desktop_devices_org ON desktop_devices (org_id, created_at);
