-- 0012_p0_identity.sql — P0-M2 enterprise identity, authorization and sessions.
--
-- Frozen decisions (v1.1 / P0-M2):
--   * `orgs` is the Tenant; every tenant table keeps `org_id` and is FORCE RLS scoped to it.
--   * Six tenant roles: org_admin / team_admin / builder / operator / viewer / auditor.
--     Legacy M1 values (owner/admin/member/viewer) remain readable for online migration and
--     are normalized to the new roles by the application (`canonicalRole`).
--   * OIDC is the only login entry; controlled JIT provisions `viewer` + default team.
--   * SCIM is authoritative for deactivation, group->team and group->role.
--   * `users` gets identity-level RLS: self + same-org-member reads only. Login-time
--     lookups by email/domain go through SECURITY DEFINER functions owned by the
--     BYPASSRLS migration role.
--   * `outbox_events` is retired from the application connection: the publisher uses a
--     dedicated platform connection (`DATABASE_PLATFORM_URL` / `DATABASE_MIGRATION_URL`).
--
-- Idempotent: re-running this file re-applies the same objects.

-- ---------------------------------------------------------------------------
-- Identity / authorization tables
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS org_domains (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  domain text NOT NULL,
  verified_at bigint,
  verification_token text,
  created_at bigint NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_org_domains_domain ON org_domains(lower(domain));
CREATE INDEX IF NOT EXISTS idx_org_domains_org ON org_domains(org_id);

CREATE TABLE IF NOT EXISTS org_idp_configs (
  org_id text PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  issuer text NOT NULL,
  client_id text NOT NULL,
  -- Reference to a secret-box payload (`v1.<iv>.<tag>.<ciphertext>`) or an external ref name.
  client_secret_ref text,
  scopes text NOT NULL DEFAULT 'openid profile email',
  group_claim text NOT NULL DEFAULT 'groups',
  jit_enabled boolean NOT NULL DEFAULT true,
  scim_only boolean NOT NULL DEFAULT false,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS group_role_map (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  idp_group text NOT NULL,
  team_id text,
  role text NOT NULL CHECK (role IN ('org_admin','team_admin','builder','operator','viewer','auditor')),
  created_at bigint NOT NULL,
  UNIQUE (org_id, idp_group),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_group_role_map_org ON group_role_map(org_id);

CREATE TABLE IF NOT EXISTS scim_tokens (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  token_hash text NOT NULL,
  label text,
  created_by text,
  created_at bigint NOT NULL,
  expires_at bigint,
  revoked_at bigint
);
CREATE INDEX IF NOT EXISTS idx_scim_tokens_org ON scim_tokens(org_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_scim_tokens_hash ON scim_tokens(token_hash);

CREATE TABLE IF NOT EXISTS resource_acls (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  resource_type text NOT NULL,
  resource_id text NOT NULL,
  subject_type text NOT NULL CHECK (subject_type IN ('user','team','role','org')),
  subject_id text,
  actions jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at bigint NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_resource_acls
  ON resource_acls(org_id, resource_type, resource_id, subject_type, COALESCE(subject_id, ''));
CREATE INDEX IF NOT EXISTS idx_resource_acls_resource ON resource_acls(org_id, resource_type, resource_id);

-- ---------------------------------------------------------------------------
-- Six tenant roles (platform defaults, org_id NULL). The legacy M1 roles stay for
-- backwards compatibility; the application maps them onto the six roles above.
-- ---------------------------------------------------------------------------
INSERT INTO roles (id, org_id, key, name, description, is_system, created_at, updated_at)
VALUES
  ('role-system-org_admin', NULL, 'org_admin', 'Organization Admin', 'tenant super-user', true, 1794096000000, 1794096000000),
  ('role-system-team_admin', NULL, 'team_admin', 'Team Admin', 'manages own teams and members', true, 1794096000000, 1794096000000),
  ('role-system-builder', NULL, 'builder', 'Builder', 'drafts and submits changes for review', true, 1794096000000, 1794096000000),
  ('role-system-operator', NULL, 'operator', 'Operator', 'publishes / starts / stops / rolls back approved versions', true, 1794096000000, 1794096000000),
  ('role-system-viewer', NULL, 'viewer', 'Viewer', 'read-only org member', true, 1794096000000, 1794096000000),
  ('role-system-auditor', NULL, 'auditor', 'Auditor', 'reads audit and usage, never workspace content', true, 1794096000000, 1794096000000)
ON CONFLICT (id) DO NOTHING;

-- Permission catalogue (P0 modules). Keep in sync with src/lib/permissions.ts; the M2
-- test suite asserts the DB rows equal the static matrix.
INSERT INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (VALUES
  ('org_admin', 'org.read'),
  ('org_admin', 'org.settings.update'),
  ('org_admin', 'org.delete'),
  ('org_admin', 'org.security.read'),
  ('org_admin', 'member.invite'),
  ('org_admin', 'member.remove'),
  ('org_admin', 'role.assign'),
  ('org_admin', 'team.read'),
  ('org_admin', 'team.manage'),
  ('org_admin', 'team.member.manage'),
  ('org_admin', 'workspace.read.self'),
  ('org_admin', 'workspace.read.any'),
  ('org_admin', 'workspace.create'),
  ('org_admin', 'workspace.access'),
  ('org_admin', 'workspace.edit.self'),
  ('org_admin', 'workspace.edit.any'),
  ('org_admin', 'workspace.delete.self'),
  ('org_admin', 'workspace.delete.other'),
  ('org_admin', 'workspace.lifecycle'),
  ('org_admin', 'workspace.publish'),
  ('org_admin', 'apikey.create.self'),
  ('org_admin', 'apikey.manage.other'),
  ('org_admin', 'model.catalog.read'),
  ('org_admin', 'model.catalog.read.all'),
  ('org_admin', 'model.policy.manage'),
  ('org_admin', 'model.budget.manage'),
  ('org_admin', 'model.credential.manage'),
  ('org_admin', 'credential.manage'),
  ('org_admin', 'prompt.edit'),
  ('org_admin', 'prompt.publish'),
  ('org_admin', 'skill.install'),
  ('org_admin', 'skill.publish'),
  ('org_admin', 'mcp.bind'),
  ('org_admin', 'mcp.manage'),
  ('org_admin', 'mcp.submit'),
  ('org_admin', 'mcp.publish'),
  ('org_admin', 'app.create'),
  ('org_admin', 'app.draft'),
  ('org_admin', 'app.submit'),
  ('org_admin', 'app.publish'),
  ('org_admin', 'app.deploy'),
  ('org_admin', 'eval.run'),
  ('org_admin', 'usage.read.self'),
  ('org_admin', 'usage.read.team'),
  ('org_admin', 'usage.read.org'),
  ('org_admin', 'usage.export'),
  ('org_admin', 'audit.read.org'),
  ('org_admin', 'approval.read'),
  ('org_admin', 'approval.decide'),
  ('org_admin', 'idp.manage'),
  ('org_admin', 'scim.manage'),
  ('org_admin', 'domain.manage'),
  ('org_admin', 'capability.manage'),
  ('org_admin', 'quota.manage'),

  ('team_admin', 'org.read'),
  ('team_admin', 'member.invite'),
  ('team_admin', 'team.read'),
  ('team_admin', 'team.manage'),
  ('team_admin', 'team.member.manage'),
  ('team_admin', 'workspace.read.any'),
  ('team_admin', 'workspace.create'),
  ('team_admin', 'workspace.access'),
  ('team_admin', 'workspace.edit.any'),
  ('team_admin', 'workspace.delete.other'),
  ('team_admin', 'workspace.lifecycle'),
  ('team_admin', 'workspace.publish'),
  ('team_admin', 'apikey.create.self'),
  ('team_admin', 'model.catalog.read'),
  ('team_admin', 'model.catalog.read.all'),
  ('team_admin', 'prompt.edit'),
  ('team_admin', 'prompt.publish'),
  ('team_admin', 'skill.install'),
  ('team_admin', 'mcp.bind'),
  ('team_admin', 'mcp.manage'),
  ('team_admin', 'mcp.submit'),
  ('team_admin', 'mcp.publish'),
  ('team_admin', 'app.create'),
  ('team_admin', 'app.draft'),
  ('team_admin', 'app.submit'),
  ('team_admin', 'app.publish'),
  ('team_admin', 'app.deploy'),
  ('team_admin', 'eval.run'),
  ('team_admin', 'usage.read.self'),
  ('team_admin', 'usage.read.team'),
  ('team_admin', 'approval.read'),
  ('team_admin', 'approval.decide'),
  ('team_admin', 'capability.manage'),

  ('builder', 'org.read'),
  ('builder', 'team.read'),
  ('builder', 'workspace.read.self'),
  ('builder', 'workspace.create'),
  ('builder', 'workspace.access'),
  ('builder', 'workspace.edit.self'),
  ('builder', 'apikey.create.self'),
  ('builder', 'model.catalog.read'),
  ('builder', 'prompt.edit'),
  ('builder', 'skill.install'),
  ('builder', 'mcp.bind'),
  ('builder', 'mcp.submit'),
  ('builder', 'app.create'),
  ('builder', 'app.draft'),
  ('builder', 'app.submit'),
  ('builder', 'eval.run'),
  ('builder', 'usage.read.self'),
  ('builder', 'approval.read'),

  ('operator', 'org.read'),
  ('operator', 'team.read'),
  ('operator', 'workspace.read.any'),
  ('operator', 'workspace.access'),
  ('operator', 'workspace.lifecycle'),
  ('operator', 'workspace.publish'),
  ('operator', 'model.catalog.read'),
  ('operator', 'model.catalog.read.all'),
  ('operator', 'skill.install'),
  ('operator', 'mcp.bind'),
  ('operator', 'mcp.publish'),
  ('operator', 'app.publish'),
  ('operator', 'app.deploy'),
  ('operator', 'eval.run'),
  ('operator', 'usage.read.self'),
  ('operator', 'approval.read'),

  ('viewer', 'org.read'),
  ('viewer', 'team.read'),
  ('viewer', 'workspace.read.self'),
  ('viewer', 'usage.read.self'),

  ('auditor', 'org.read'),
  ('auditor', 'team.read'),
  ('auditor', 'org.security.read'),
  ('auditor', 'audit.read.org'),
  ('auditor', 'usage.read.org'),
  ('auditor', 'usage.export'),
  ('auditor', 'approval.read')
) AS p(role_key, permission) ON p.role_key = r.key
WHERE r.org_id IS NULL
ON CONFLICT (role_id, permission) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Extend the membership role check. Legacy values are kept so existing rows stay valid.
-- ---------------------------------------------------------------------------
ALTER TABLE memberships DROP CONSTRAINT IF EXISTS memberships_role_check;
ALTER TABLE memberships ADD CONSTRAINT memberships_role_check
  CHECK (role IN ('owner','admin','member','viewer','org_admin','team_admin','builder','operator','auditor'));

-- ---------------------------------------------------------------------------
-- RLS: every new table is strict tenant-scoped (same policy as 0011 strict tables).
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'org_domains',
    'org_idp_configs',
    'group_role_map',
    'scim_tokens',
    'resource_acls'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', target);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', target);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I FOR ALL '
      'USING (org_id = NULLIF(current_setting(''app.org_id'', true), '''')) '
      'WITH CHECK (org_id = NULLIF(current_setting(''app.org_id'', true), ''''))',
      target
    );
  END LOOP;
END $$;

-- SCIM bearer-token bootstrap: the token is presented before the tenant is known, so a
-- single row is exposed only when the request-scoped hash matches it.
DROP POLICY IF EXISTS scim_token_hash_lookup ON scim_tokens;
CREATE POLICY scim_token_hash_lookup ON scim_tokens FOR SELECT
  USING (
    NULLIF(current_setting('app.scim_token_hash', true), '') IS NOT NULL
    AND token_hash = NULLIF(current_setting('app.scim_token_hash', true), '')
  );

-- ---------------------------------------------------------------------------
-- users: global identity table, now identity-level RLS.
--   * a user always reads/updates their own row;
--   * org members can read the rows of users who are active members of the current org
--     (needed by member lists, SCIM and audit rendering);
--   * inserts are self-scoped; cross-user provisioning goes through app_ensure_user().
-- ---------------------------------------------------------------------------
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS users_self_read ON users;
CREATE POLICY users_self_read ON users FOR SELECT
  USING (
    NULLIF(current_setting('app.user_id', true), '') IS NOT NULL
    AND id = NULLIF(current_setting('app.user_id', true), '')
  );

DROP POLICY IF EXISTS users_org_member_read ON users;
CREATE POLICY users_org_member_read ON users FOR SELECT
  USING (
    NULLIF(current_setting('app.org_id', true), '') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM memberships m
      WHERE m.user_id = users.id
        AND m.org_id = NULLIF(current_setting('app.org_id', true), '')
    )
  );

DROP POLICY IF EXISTS users_self_insert ON users;
CREATE POLICY users_self_insert ON users FOR INSERT
  WITH CHECK (
    NULLIF(current_setting('app.user_id', true), '') IS NOT NULL
    AND id = NULLIF(current_setting('app.user_id', true), '')
  );

DROP POLICY IF EXISTS users_self_update ON users;
CREATE POLICY users_self_update ON users FOR UPDATE
  USING (id = NULLIF(current_setting('app.user_id', true), ''))
  WITH CHECK (id = NULLIF(current_setting('app.user_id', true), ''));

COMMENT ON TABLE users IS
  'Global identity table with identity-level RLS: self + active same-org members; login lookups use SECURITY DEFINER helpers.';

-- ---------------------------------------------------------------------------
-- outbox_events: now tenant-scoped RLS. The publisher reads/writes it through a
-- dedicated platform connection (BYPASSRLS), never through the request role.
-- ---------------------------------------------------------------------------
ALTER TABLE outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON outbox_events;
CREATE POLICY tenant_isolation ON outbox_events FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

COMMENT ON TABLE outbox_events IS
  'Internal outbox/event bus. Tenant RLS applies to opencode_app; the publisher uses a dedicated BYPASSRLS platform connection.';

-- Pre-authentication denials (unknown domain / failed OIDC exchange) have no tenant context.
-- Allow the request role to append org-less audit rows only when no tenant scope is set; every
-- tenant-scoped audit row still goes through tenant_isolation.
DROP POLICY IF EXISTS platform_audit_insert ON audit_logs;
CREATE POLICY platform_audit_insert ON audit_logs FOR INSERT
  WITH CHECK (
    org_id IS NULL
    AND NULLIF(current_setting('app.org_id', true), '') IS NULL
  );

-- ---------------------------------------------------------------------------
-- SECURITY DEFINER helpers for pre-tenant login / provisioning lookups.
-- Owned by the BYPASSRLS migration role (opencode_platform in production).
-- Each helper exposes the narrow columns required by the caller.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_resolve_org_by_domain(p_domain text)
RETURNS TABLE (org_id text, domain text, verified_at bigint)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT d.org_id, d.domain, d.verified_at
  FROM org_domains d
  JOIN orgs o ON o.id = d.org_id
  WHERE lower(d.domain) = lower(p_domain)
    AND d.verified_at IS NOT NULL
    AND o.status = 'active'
$$;

CREATE OR REPLACE FUNCTION app_find_user_by_email(p_email text)
RETURNS TABLE (id text, email text, display_name text, status text, created_at bigint)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT u.id, u.email, u.display_name, u.status, u.created_at
  FROM users u
  WHERE lower(u.email) = lower(p_email)
  LIMIT 1
$$;

CREATE OR REPLACE FUNCTION app_ensure_user(p_id text, p_email text, p_display_name text, p_now bigint)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  INSERT INTO users (id, email, display_name, locale, status, created_at)
  VALUES (p_id, lower(p_email), p_display_name, 'zh-CN', 'active', p_now)
  ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
  RETURNING id
$$;

REVOKE ALL ON FUNCTION app_resolve_org_by_domain(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_find_user_by_email(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_ensure_user(text, text, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_resolve_org_by_domain(text) TO opencode_app, opencode_platform;
GRANT EXECUTE ON FUNCTION app_find_user_by_email(text) TO opencode_app, opencode_platform;
GRANT EXECUTE ON FUNCTION app_ensure_user(text, text, text, bigint) TO opencode_app, opencode_platform;

COMMENT ON FUNCTION app_resolve_org_by_domain(text) IS
  'OIDC login: resolve a verified email domain to its tenant before app.org_id is known.';
COMMENT ON FUNCTION app_find_user_by_email(text) IS
  'OIDC / invitation login: find the global identity by exact email before app.user_id is known.';
COMMENT ON FUNCTION app_ensure_user(text, text, text, bigint) IS
  'JIT / SCIM / invitation provisioning: idempotently create the global identity row.';
