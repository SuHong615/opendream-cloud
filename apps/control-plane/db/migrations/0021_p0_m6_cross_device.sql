-- P0-M6 cross-device minimal loop (SQLite test parity).
-- The PG counterpart is db/pg/0023_p0_m6_cross_device.sql.
--
-- Frozen decisions:
--   * Cloud is the single authority for devices, sessions and notifications.
--   * Desktop/Mobile only consume notifications and read models; offline writes stay P2.
--   * can_see_* scope is an application ACL; SQLite has no RLS, so the API filters org/user.
--   * push_token_ref is a reference only; no push secret is stored here.
--   * one device may bind several session rows (device_sessions); revoking a device revokes all
--     still-active bound sessions so the next request fails authentication.

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('desktop','mobile','web')),
  name TEXT NOT NULL,
  push_token_ref TEXT,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','revoked')),
  last_seen_at INTEGER,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  UNIQUE (id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_devices_org_user_created ON devices(org_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_devices_org_state_created ON devices(org_id, state, created_at DESC);

-- (id, org_id) stays globally unique but lets device_sessions use a composite FK, so a row can
-- never bind a session that belongs to another tenant even if the application code regresses.
CREATE UNIQUE INDEX IF NOT EXISTS uq_sessions_id_org ON sessions(id, org_id);

CREATE TABLE IF NOT EXISTS device_sessions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  UNIQUE (id, org_id),
  UNIQUE (device_id, session_id),
  FOREIGN KEY (device_id, org_id) REFERENCES devices(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (session_id, org_id) REFERENCES sessions(id, org_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_device_sessions_org_device ON device_sessions(org_id, device_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_device_sessions_org_session ON device_sessions(org_id, session_id);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('approval','task','system')),
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  ref TEXT NOT NULL DEFAULT '{}',
  read_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_notifications_org_user_created ON notifications(org_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_org_user_unread ON notifications(org_id, user_id, created_at DESC)
  WHERE read_at IS NULL;

-- P0-M6 permission catalogue deltas (keep in sync with packages/shared/src/permissions.ts).
INSERT OR IGNORE INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (
  SELECT 'org_admin' AS role_key, 'device.register' AS permission
  UNION ALL SELECT 'org_admin', 'device.manage'
  UNION ALL SELECT 'org_admin', 'notify.read'
  UNION ALL SELECT 'team_admin', 'device.register'
  UNION ALL SELECT 'team_admin', 'notify.read'
  UNION ALL SELECT 'builder', 'device.register'
  UNION ALL SELECT 'builder', 'notify.read'
  UNION ALL SELECT 'viewer', 'device.register'
  UNION ALL SELECT 'viewer', 'notify.read'
  UNION ALL SELECT 'auditor', 'notify.read'
) AS p ON p.role_key = r.key
WHERE r.org_id IS NULL;
