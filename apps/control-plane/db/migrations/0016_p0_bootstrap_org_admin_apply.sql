-- P0-BOOTSTRAP SQLite test parity: org_admin may apply for a workspace entitlement.
-- Self-approval remains an API-level authorization rule; this only seeds the permission catalogue.
INSERT OR IGNORE INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (SELECT 'org_admin' AS role_key, 'workspace.entitlement.apply' AS permission) p
  ON p.role_key = r.key
WHERE r.org_id IS NULL;
