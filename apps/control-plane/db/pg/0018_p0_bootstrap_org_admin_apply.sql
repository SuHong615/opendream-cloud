-- P0-BOOTSTRAP: org_admin may apply for a workspace entitlement but cannot approve its own request.
-- Keep in sync with packages/shared/src/permissions.ts; m2-identity asserts DB rows equal the matrix.
INSERT INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (VALUES ('org_admin', 'workspace.entitlement.apply')) AS p(role_key, permission)
  ON p.role_key = r.key
WHERE r.org_id IS NULL
ON CONFLICT (role_id, permission) DO NOTHING;
