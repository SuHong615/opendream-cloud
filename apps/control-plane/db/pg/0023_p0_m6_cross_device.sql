-- 0023_p0_m6_cross_device.sql — P0-M6 cross-device minimal loop.
--
-- Frozen decisions (docs/03-design/IA.md §9, docs/03-design/PRODUCT-DESIGN.md §5.4):
--   * Cloud is the single authority for devices, sessions and notifications.
--   * Desktop/Mobile only consume notifications and read models; offline writes stay P2.
--   * every table carries org_id and FORCE RLS; a cross-tenant id is reported as 404 by the API.
--   * push_token_ref is a reference only; no push secret is stored here.
--   * one device may bind several session rows (device_sessions); revoking a device revokes all
--     still-active bound sessions so the next request fails authentication.
--
-- Idempotent: re-running this file re-applies the same objects.

CREATE TABLE IF NOT EXISTS devices (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('desktop','mobile','web')),
  name text NOT NULL,
  push_token_ref text,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','revoked')),
  last_seen_at bigint,
  created_at bigint NOT NULL,
  revoked_at bigint,
  UNIQUE (id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_devices_org_user_created ON devices(org_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_devices_org_state_created ON devices(org_id, state, created_at DESC);

-- (id, org_id) stays globally unique but lets device_sessions use a composite FK, so a row can
-- never bind a session that belongs to another tenant even if the application code regresses.
CREATE UNIQUE INDEX IF NOT EXISTS uq_sessions_id_org ON sessions(id, org_id);

CREATE TABLE IF NOT EXISTS device_sessions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL,
  session_id text NOT NULL,
  created_at bigint NOT NULL,
  revoked_at bigint,
  UNIQUE (id, org_id),
  UNIQUE (device_id, session_id),
  FOREIGN KEY (device_id, org_id) REFERENCES devices(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (session_id, org_id) REFERENCES sessions(id, org_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_device_sessions_org_device ON device_sessions(org_id, device_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_device_sessions_org_session ON device_sessions(org_id, session_id);

CREATE TABLE IF NOT EXISTS notifications (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('approval','task','system')),
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  ref jsonb NOT NULL DEFAULT '{}'::jsonb,
  read_at bigint,
  created_at bigint NOT NULL,
  UNIQUE (id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_notifications_org_user_created ON notifications(org_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_org_user_unread ON notifications(org_id, user_id, created_at DESC)
  WHERE read_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON devices TO opencode_app, opencode_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON device_sessions TO opencode_app, opencode_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON notifications TO opencode_app, opencode_platform;

ALTER TABLE devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE devices FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON devices;
CREATE POLICY tenant_isolation ON devices FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

ALTER TABLE device_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON device_sessions;
CREATE POLICY tenant_isolation ON device_sessions FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON notifications;
CREATE POLICY tenant_isolation ON notifications FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

COMMENT ON TABLE devices IS 'P0-M6 registered desktop/mobile/web devices. push_token_ref is a reference only.';
COMMENT ON TABLE device_sessions IS 'P0-M6 device-to-session bindings; revoking a device revokes these sessions.';
COMMENT ON TABLE notifications IS 'P0-M6 cloud-authoritative notification feed; devices are consumers only.';

-- P0-M6 permission catalogue deltas (keep in sync with packages/shared/src/permissions.ts).
INSERT INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (VALUES
  ('org_admin','device.register'), ('org_admin','device.manage'), ('org_admin','notify.read'),
  ('team_admin','device.register'), ('team_admin','notify.read'),
  ('builder','device.register'), ('builder','notify.read'),
  ('viewer','device.register'), ('viewer','notify.read'),
  ('auditor','notify.read')
) AS p(role_key, permission) ON p.role_key = r.key
WHERE r.org_id IS NULL
ON CONFLICT (role_id, permission) DO NOTHING;
