-- 0009_outbox.sql — PostgreSQL translation of db/migrations/0009_outbox.sql.
CREATE TABLE IF NOT EXISTS outbox_events (
  id text PRIMARY KEY,
  org_id text,
  topic text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  available_at bigint NOT NULL,
  created_at bigint NOT NULL,
  published_at bigint,
  last_error text
);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_events (status, available_at);
CREATE INDEX IF NOT EXISTS idx_outbox_org ON outbox_events (org_id, created_at);
