-- 0014_p0_m3_grant_subject_scope.sql -- P0-M3 grant subject narrowing.
--
-- P0 exposes org visibility through `capabilities.visibility = 'org'`; capability grants are
-- only explicit team/user exceptions. M1 originally modelled `org` / `role` subjects. Before
-- narrowing the database CHECK, preserve org grants by attaching them to the tenant's default
-- team, and audit then remove role grants (there was no P0 UI that produced them).
--
-- Idempotent: the migration runner applies each file once, and every statement is safe to
-- replay against an already-normalized table.

-- Preserve every action when an org grant and an active default-team grant would collide.
WITH org_grants AS (
  SELECT g.org_id, g.capability_id, g.actions
  FROM capability_grants g
  WHERE g.subject_type = 'org' AND g.revoked_at IS NULL
), merged AS (
  UPDATE capability_grants target
  SET actions = COALESCE(
        (
          SELECT to_jsonb(array_agg(DISTINCT value ORDER BY value))
          FROM jsonb_array_elements_text(COALESCE(target.actions, '[]'::jsonb) || COALESCE(source.actions, '[]'::jsonb)) AS values(value)
        ),
        '[]'::jsonb
      )
  FROM org_grants source
  JOIN teams default_team
    ON default_team.org_id = source.org_id AND default_team.is_default = TRUE
  WHERE target.org_id = source.org_id
    AND target.capability_id = source.capability_id
    AND target.subject_type = 'team'
    AND target.subject_id = default_team.id
    AND target.revoked_at IS NULL
  RETURNING target.id
)
-- Duplicate org grants are retained as revoked history after their actions were merged.
UPDATE capability_grants grant_row
SET revoked_at = (extract(epoch FROM clock_timestamp()) * 1000)::bigint
WHERE grant_row.subject_type = 'org'
  AND grant_row.revoked_at IS NULL
  AND EXISTS (
    SELECT 1
    FROM teams default_team
    JOIN capability_grants existing
      ON existing.org_id = grant_row.org_id
     AND existing.capability_id = grant_row.capability_id
     AND existing.subject_type = 'team'
     AND existing.subject_id = default_team.id
     AND existing.revoked_at IS NULL
    WHERE default_team.org_id = grant_row.org_id
      AND default_team.is_default = TRUE
  );

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM capability_grants g
    WHERE g.subject_type = 'org'
      AND NOT EXISTS (
        SELECT 1 FROM teams t WHERE t.org_id = g.org_id AND t.is_default = TRUE
      )
  ) THEN
    RAISE EXCEPTION 'cannot migrate org capability grants: tenant has no default team';
  END IF;
END $$;

-- Remaining org grants now express an explicit grant for the tenant default team.
UPDATE capability_grants g
SET subject_type = 'team',
    subject_id = t.id
FROM teams t
WHERE t.org_id = g.org_id
  AND t.is_default = TRUE
  AND g.subject_type = 'org';

-- Role grants have no P0 producer. Keep an immutable audit trail before removing the rows.
INSERT INTO audit_logs (
  id, org_id, actor_type, actor_id, actor_ip, user_agent, action, resource_type,
  resource_id, outcome, detail, request_id, created_at
)
SELECT
  'audit-m3-0014-role-' || md5(g.id),
  g.org_id,
  'system',
  NULL,
  NULL,
  NULL,
  'capability.grant.migration_role_removed',
  'capability_grant',
  g.id,
  'success',
  jsonb_build_object(
    'capability_id', g.capability_id,
    'subject_type', g.subject_type,
    'subject_id', g.subject_id,
    'actions', g.actions,
    'reason', 'P0 grant subjects narrowed to team/user'
  ),
  'migration:0014',
  (extract(epoch FROM clock_timestamp()) * 1000)::bigint
FROM capability_grants g
WHERE g.subject_type = 'role'
ON CONFLICT (id) DO NOTHING;

DELETE FROM capability_grants WHERE subject_type = 'role';

-- Drop every predicate that constrains subject_type, then install the narrowed contract.
DO $$
DECLARE
  constraint_row record;
BEGIN
  FOR constraint_row IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'capability_grants'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%subject_type%'
  LOOP
    EXECUTE format('ALTER TABLE capability_grants DROP CONSTRAINT %I', constraint_row.conname);
  END LOOP;
END $$;

ALTER TABLE capability_grants ALTER COLUMN subject_type DROP DEFAULT;
ALTER TABLE capability_grants
  ADD CONSTRAINT capability_grants_subject_type_check
  CHECK (subject_type IN ('team', 'user'));

COMMENT ON COLUMN capability_grants.subject_type IS
  'Explicit grant subject: team or user only. Org-wide visibility is capabilities.visibility=org.';
