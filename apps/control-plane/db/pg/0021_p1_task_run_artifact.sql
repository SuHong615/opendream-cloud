-- P1 Task / Run / Artifact work chain (PG 0021, allocated by coordinator).
ALTER TABLE org_quotas ADD COLUMN IF NOT EXISTS tasks integer NOT NULL DEFAULT 100;
ALTER TABLE team_quotas ADD COLUMN IF NOT EXISTS tasks integer NOT NULL DEFAULT 100;

CREATE TABLE IF NOT EXISTS tasks (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  team_id text NOT NULL,
  app_id text NOT NULL,
  deployment_id text NOT NULL,
  release_id text NOT NULL,
  created_by text NOT NULL,
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','running','succeeded','failed','cancelled')),
  input jsonb NOT NULL DEFAULT '{}'::jsonb,
  request_id text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (id, org_id),
  UNIQUE (id, release_id, org_id),
  FOREIGN KEY (team_id, org_id) REFERENCES teams(id, org_id),
  FOREIGN KEY (app_id, org_id) REFERENCES applications(id, org_id),
  FOREIGN KEY (deployment_id, org_id) REFERENCES deployments(id, org_id),
  FOREIGN KEY (release_id, org_id) REFERENCES releases(id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_tasks_org_state_created ON tasks(org_id, state, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_org_team_created ON tasks(org_id, team_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_org_app_created ON tasks(org_id, app_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_org_deployment_created ON tasks(org_id, deployment_id, created_at DESC);

CREATE OR REPLACE FUNCTION enforce_task_binding_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.team_id IS DISTINCT FROM OLD.team_id
     OR NEW.app_id IS DISTINCT FROM OLD.app_id
     OR NEW.deployment_id IS DISTINCT FROM OLD.deployment_id
     OR NEW.release_id IS DISTINCT FROM OLD.release_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'task binding is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_tasks_binding_immutable ON tasks;
CREATE TRIGGER trg_tasks_binding_immutable BEFORE UPDATE OF team_id, app_id, deployment_id, release_id, created_by
  ON tasks FOR EACH ROW EXECUTE FUNCTION enforce_task_binding_immutable();

CREATE TABLE IF NOT EXISTS task_runs (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  task_id text NOT NULL,
  release_id text NOT NULL,
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','running','succeeded','failed','cancelled')),
  started_at bigint,
  ended_at bigint,
  usage jsonb NOT NULL DEFAULT '{}'::jsonb,
  error text,
  idempotency_key text,
  idempotency_hash text,
  request_id text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (id, org_id),
  UNIQUE (id, task_id, org_id),
  FOREIGN KEY (task_id, release_id, org_id) REFERENCES tasks(id, release_id, org_id),
  FOREIGN KEY (release_id, org_id) REFERENCES releases(id, org_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_task_runs_idempotency
  ON task_runs(org_id, task_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_task_runs_org_state_created ON task_runs(org_id, state, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_runs_org_task_created ON task_runs(org_id, task_id, created_at DESC);

CREATE TABLE IF NOT EXISTS task_artifacts (
  id text PRIMARY KEY,
  run_id text NOT NULL,
  task_id text NOT NULL,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  kind text NOT NULL,
  storage_ref text NOT NULL,
  sha256 text NOT NULL,
  size bigint NOT NULL CHECK (size >= 0),
  idempotency_key text,
  idempotency_hash text,
  created_at bigint NOT NULL,
  UNIQUE (id, org_id),
  FOREIGN KEY (run_id, task_id, org_id) REFERENCES task_runs(id, task_id, org_id),
  FOREIGN KEY (task_id, org_id) REFERENCES tasks(id, org_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_task_artifacts_idempotency
  ON task_artifacts(org_id, run_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_task_artifacts_org_task_created ON task_artifacts(org_id, task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_artifacts_org_run_created ON task_artifacts(org_id, run_id, created_at DESC);

CREATE TABLE IF NOT EXISTS task_events (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  task_id text NOT NULL,
  run_id text,
  state text NOT NULL CHECK (state IN ('queued','running','succeeded','failed','cancelled')),
  reason text,
  actor_type text NOT NULL CHECK (actor_type IN ('user','service','system')),
  actor_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key text,
  created_at bigint NOT NULL,
  UNIQUE (id, org_id),
  FOREIGN KEY (task_id, org_id) REFERENCES tasks(id, org_id),
  FOREIGN KEY (run_id, task_id, org_id) REFERENCES task_runs(id, task_id, org_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_task_events_idempotency
  ON task_events(org_id, run_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_task_events_org_task_created ON task_events(org_id, task_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_task_events_org_run_created ON task_events(org_id, run_id, created_at ASC);

ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON tasks;
CREATE POLICY tenant_isolation ON tasks FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

ALTER TABLE task_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON task_runs;
CREATE POLICY tenant_isolation ON task_runs FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

ALTER TABLE task_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_artifacts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON task_artifacts;
CREATE POLICY tenant_isolation ON task_artifacts FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

ALTER TABLE task_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON task_events;
CREATE POLICY tenant_isolation ON task_events FOR ALL
  USING (org_id = NULLIF(current_setting('app.org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE ON tasks TO opencode_app, opencode_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON task_runs TO opencode_app, opencode_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON task_artifacts TO opencode_app, opencode_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON task_events TO opencode_app, opencode_platform;

CREATE OR REPLACE FUNCTION enforce_task_events_append_only() RETURNS trigger AS $$
BEGIN
  -- Application mutations are append-only. Platform/migration roles may still perform
  -- tenant cleanup (for example org cascades) under a separately audited control.
  IF current_user = 'opencode_app' THEN
    RAISE EXCEPTION 'task_events are append-only' USING ERRCODE = '55000';
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_task_events_no_update ON task_events;
CREATE TRIGGER trg_task_events_no_update BEFORE UPDATE ON task_events
  FOR EACH ROW EXECUTE FUNCTION enforce_task_events_append_only();
DROP TRIGGER IF EXISTS trg_task_events_no_delete ON task_events;
CREATE TRIGGER trg_task_events_no_delete BEFORE DELETE ON task_events
  FOR EACH ROW EXECUTE FUNCTION enforce_task_events_append_only();

INSERT INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (VALUES
  ('org_admin','work.task.read'), ('org_admin','work.task.create'), ('org_admin','work.task.cancel'),
  ('org_admin','work.artifact.read'), ('org_admin','work.artifact.share'),
  ('team_admin','work.task.read'), ('team_admin','work.task.create'), ('team_admin','work.task.cancel'),
  ('team_admin','work.artifact.read'), ('team_admin','work.artifact.share'),
  ('builder','work.task.read'), ('builder','work.task.create'), ('builder','work.task.cancel'),
  ('builder','work.artifact.read'), ('builder','work.artifact.share'),
  ('viewer','work.task.read'), ('viewer','work.task.create'), ('viewer','work.task.cancel'), ('viewer','work.artifact.read'),
  ('auditor','work.task.read'), ('auditor','work.artifact.read')
) AS p(role_key, permission) ON p.role_key = r.key
WHERE r.org_id IS NULL
ON CONFLICT (role_id, permission) DO NOTHING;
