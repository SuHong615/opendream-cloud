-- 0011_p0_rls.sql — P0-M1 PostgreSQL RLS and application roles.
--
-- Frozen decisions (v1.1 / ADR-008):
--   * Single database, row-level isolation to the org (Tenant) granularity only.
--   * ENABLE + FORCE ROW LEVEL SECURITY: even the table owner is filtered.
--   * Application role `opencode_app` has NO BYPASSRLS. `opencode_platform` has BYPASSRLS
--     and is used only for migrations / backfills / operations.
--   * Team isolation is application ACL + composite FK, not a second RLS layer.
--
-- `current_setting('app.org_id', true)` (missing_ok=true) returns NULL when the request
-- forgot to set the GUC, so the comparison is NULL and SELECT returns zero rows instead of
-- raising an error. Empty text is normalized with NULLIF for the same reason.
--
-- Implementation is idempotent: re-running this file re-applies the same roles/policies.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opencode_platform') THEN
    -- LOGIN without a password: the DBA provisions credentials/secret storage.
    CREATE ROLE opencode_platform LOGIN BYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opencode_app') THEN
    CREATE ROLE opencode_app LOGIN NOBYPASSRLS;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO opencode_app, opencode_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO opencode_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO opencode_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO opencode_platform;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO opencode_platform;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO opencode_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO opencode_app;

-- ---------------------------------------------------------------------------
-- Strict tenant tables: every row belongs to exactly one org.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'memberships',
    'workspaces',
    'workspace_events',
    'model_policies',
    'model_policy_rules',
    'litellm_keys',
    'usage_records',
    'idempotency_keys',
    'mcp_tool_policies',
    'mcp_call_logs',
    'org_quotas',
    'desktop_pairings',
    'desktop_devices',
    'credentials',
    'teams',
    'team_members',
    'team_quotas',
    'team_policies',
    'sessions',
    'capability_grants',
    'approvals'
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

-- ---------------------------------------------------------------------------
-- Mixed tables: org_id IS NULL means a platform-level shared row.
-- The app may read platform rows for the current tenant, but writes must be org-scoped;
-- platform rows are written only by opencode_platform (BYPASSRLS).
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'model_providers',
    'models',
    'prompts',
    'audit_logs',
    'roles',
    'capabilities'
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
    EXECUTE format('DROP POLICY IF EXISTS platform_shared_read ON %I', target);
    EXECUTE format(
      'CREATE POLICY platform_shared_read ON %I FOR SELECT '
      'USING (org_id IS NULL AND NULLIF(current_setting(''app.org_id'', true), '''') IS NOT NULL)',
      target
    );
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- orgs: the tenant boundary row is keyed by id, not org_id.
-- opencode_app can see/update only the current org; platform role bypasses.
-- ---------------------------------------------------------------------------
ALTER TABLE orgs ENABLE ROW LEVEL SECURITY;
ALTER TABLE orgs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON orgs;
CREATE POLICY tenant_isolation ON orgs FOR ALL
  USING (id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (id = NULLIF(current_setting('app.org_id', true), ''));
-- GET /api/v1/me lists all orgs the current user belongs to. The subquery on memberships is
-- itself RLS-filtered by membership_self_read (below), so only the user's own memberships count.
DROP POLICY IF EXISTS orgs_self_read ON orgs;
CREATE POLICY orgs_self_read ON orgs FOR SELECT
  USING (
    NULLIF(current_setting('app.user_id', true), '') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM memberships m
      WHERE m.org_id = orgs.id
        AND m.user_id = NULLIF(current_setting('app.user_id', true), '')
        AND m.status = 'active'
    )
  );
COMMENT ON POLICY tenant_isolation ON orgs IS
  'Tenant-boundary row: only the current app.org_id is visible to opencode_app.';

-- ---------------------------------------------------------------------------
-- api_keys has a bootstrap exception: key authentication must locate a key by its
-- public prefix before app.org_id is known. The look-up is limited to the exact prefix
-- supplied by the caller (the caller already knows it, so this leaks nothing else).
-- ---------------------------------------------------------------------------
ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON api_keys;
CREATE POLICY tenant_isolation ON api_keys FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));
DROP POLICY IF EXISTS api_key_prefix_lookup ON api_keys;
CREATE POLICY api_key_prefix_lookup ON api_keys FOR SELECT
  USING (
    NULLIF(current_setting('app.api_key_prefix', true), '') IS NOT NULL
    AND prefix = NULLIF(current_setting('app.api_key_prefix', true), '')
  );

-- ---------------------------------------------------------------------------
-- Desktop device / pairing bootstrap exceptions. Device and pairing tokens are
-- presented before the org is known; each policy only exposes the single row whose
-- (caller-supplied) token hash matches the request-scoped GUC.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS desktop_device_token_lookup ON desktop_devices;
CREATE POLICY desktop_device_token_lookup ON desktop_devices FOR SELECT
  USING (
    NULLIF(current_setting('app.device_token_hash', true), '') IS NOT NULL
    AND token_hash = NULLIF(current_setting('app.device_token_hash', true), '')
  );

DROP POLICY IF EXISTS desktop_pairing_code_lookup ON desktop_pairings;
CREATE POLICY desktop_pairing_code_lookup ON desktop_pairings FOR SELECT
  USING (
    NULLIF(current_setting('app.pairing_code_hash', true), '') IS NOT NULL
    AND code_hash = NULLIF(current_setting('app.pairing_code_hash', true), '')
  );

-- ---------------------------------------------------------------------------
-- memberships bootstrap exception: an existing user logging in must discover the
-- first active membership before the app knows the org. Only that user's own rows
-- are exposed (`app.user_id` is set from the authenticated user id).
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS membership_self_read ON memberships;
CREATE POLICY membership_self_read ON memberships FOR SELECT
  USING (
    NULLIF(current_setting('app.user_id', true), '') IS NOT NULL
    AND user_id = NULLIF(current_setting('app.user_id', true), '')
  );

-- ---------------------------------------------------------------------------
-- outbox_events is an internal event-bus table (DATA-MODEL §4.2: service role). It is
-- intentionally NOT row-level-secured: the publisher must scan pending events across all
-- tenants. Tenant reads are still forced by the /outbox route (`org_id = ?`), and the
-- table carries no end-user business payload beyond event metadata. Revisit in M2 when
-- the publisher gets a dedicated platform connection.
-- ---------------------------------------------------------------------------
COMMENT ON TABLE outbox_events IS
  'Internal outbox/event bus (service role). M1 exception: RLS not enabled; API filters by org_id.';

-- ---------------------------------------------------------------------------
-- users is the global identity table (DATA-MODEL §3.1: no tenant key).
-- It intentionally has no RLS in M1; identity rows carry no org business data and are
-- reached only through org-scoped memberships. Identity-level RLS (self + platform
-- admin) is deferred to M2, tracked in KNOWN_GAPS.md.
-- ---------------------------------------------------------------------------
COMMENT ON TABLE users IS
  'Global identity table (no tenant key). M1 exception: RLS is not enabled; see KNOWN_GAPS.';

COMMENT ON ROLE opencode_app IS
  'Control-plane application role. NOBYPASSRLS; every request sets app.org_id via SET LOCAL.';
COMMENT ON ROLE opencode_platform IS
  'Migration/backfill role. BYPASSRLS; never used by the request-serving process.';
