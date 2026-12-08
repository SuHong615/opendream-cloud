-- P1 Task / Run / Artifact work chain (SQLite test parity; PG counterpart is 0021).
ALTER TABLE org_quotas ADD COLUMN tasks INTEGER NOT NULL DEFAULT 100;
ALTER TABLE team_quotas ADD COLUMN tasks INTEGER NOT NULL DEFAULT 100;

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  deployment_id TEXT NOT NULL,
  release_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','running','succeeded','failed','cancelled')),
  input TEXT NOT NULL DEFAULT '{}',
  request_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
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
CREATE TRIGGER IF NOT EXISTS trg_tasks_binding_immutable
BEFORE UPDATE OF team_id, app_id, deployment_id, release_id, created_by ON tasks
WHEN OLD.team_id IS NOT NEW.team_id
  OR OLD.app_id IS NOT NEW.app_id
  OR OLD.deployment_id IS NOT NEW.deployment_id
  OR OLD.release_id IS NOT NEW.release_id
  OR OLD.created_by IS NOT NEW.created_by
BEGIN
  SELECT RAISE(ABORT, 'task binding is immutable');
END;

CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  release_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','running','succeeded','failed','cancelled')),
  started_at INTEGER,
  ended_at INTEGER,
  usage TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  idempotency_key TEXT,
  idempotency_hash TEXT,
  request_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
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
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  storage_ref TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 0),
  idempotency_key TEXT,
  idempotency_hash TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (id, org_id),
  FOREIGN KEY (run_id, task_id, org_id) REFERENCES task_runs(id, task_id, org_id),
  FOREIGN KEY (task_id, org_id) REFERENCES tasks(id, org_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_task_artifacts_idempotency
  ON task_artifacts(org_id, run_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_task_artifacts_org_task_created ON task_artifacts(org_id, task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_artifacts_org_run_created ON task_artifacts(org_id, run_id, created_at DESC);

CREATE TABLE IF NOT EXISTS task_events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  run_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued','running','succeeded','failed','cancelled')),
  reason TEXT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user','service','system')),
  actor_id TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (id, org_id),
  FOREIGN KEY (task_id, org_id) REFERENCES tasks(id, org_id),
  FOREIGN KEY (run_id, task_id, org_id) REFERENCES task_runs(id, task_id, org_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_task_events_idempotency
  ON task_events(org_id, run_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_task_events_org_task_created ON task_events(org_id, task_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_task_events_org_run_created ON task_events(org_id, run_id, created_at ASC);

CREATE TRIGGER IF NOT EXISTS trg_task_events_no_update
BEFORE UPDATE ON task_events
BEGIN
  SELECT RAISE(ABORT, 'task_events are append-only');
END;
CREATE TRIGGER IF NOT EXISTS trg_task_events_no_delete
BEFORE DELETE ON task_events
BEGIN
  SELECT RAISE(ABORT, 'task_events are append-only');
END;

INSERT OR IGNORE INTO role_permissions (id, role_id, permission, created_at)
SELECT 'rp-' || r.key || '-' || p.permission, r.id, p.permission, 1794096000000
FROM roles r
JOIN (
  SELECT 'org_admin' AS role_key, 'work.task.read' AS permission
  UNION ALL SELECT 'org_admin', 'work.task.create'
  UNION ALL SELECT 'org_admin', 'work.task.cancel'
  UNION ALL SELECT 'org_admin', 'work.artifact.read'
  UNION ALL SELECT 'org_admin', 'work.artifact.share'
  UNION ALL SELECT 'team_admin', 'work.task.read'
  UNION ALL SELECT 'team_admin', 'work.task.create'
  UNION ALL SELECT 'team_admin', 'work.task.cancel'
  UNION ALL SELECT 'team_admin', 'work.artifact.read'
  UNION ALL SELECT 'team_admin', 'work.artifact.share'
  UNION ALL SELECT 'builder', 'work.task.read'
  UNION ALL SELECT 'builder', 'work.task.create'
  UNION ALL SELECT 'builder', 'work.task.cancel'
  UNION ALL SELECT 'builder', 'work.artifact.read'
  UNION ALL SELECT 'builder', 'work.artifact.share'
  UNION ALL SELECT 'viewer', 'work.task.read'
  UNION ALL SELECT 'viewer', 'work.task.create'
  UNION ALL SELECT 'viewer', 'work.task.cancel'
  UNION ALL SELECT 'viewer', 'work.artifact.read'
  UNION ALL SELECT 'auditor', 'work.task.read'
  UNION ALL SELECT 'auditor', 'work.artifact.read'
) AS p ON p.role_key = r.key
WHERE r.org_id IS NULL;
