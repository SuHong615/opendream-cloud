// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import { migratePostgres } from "../src/db/postgres-migrate";

const url = process.env.TEST_POSTGRES_URL;

if (!url) {
  console.warn("[p1-task-pg] TEST_POSTGRES_URL is not set; skipping Task/Run/Artifact PostgreSQL RLS tests.");
}

const tenantA = crypto.randomUUID();
const tenantB = crypto.randomUUID();
const userA = crypto.randomUUID();
const userB = crypto.randomUUID();
const teamA = crypto.randomUUID();
const teamB = crypto.randomUUID();
const appA = crypto.randomUUID();
const appB = crypto.randomUUID();
const releaseA1 = crypto.randomUUID();
const releaseA2 = crypto.randomUUID();
const releaseB = crypto.randomUUID();
const deploymentA1 = crypto.randomUUID();
const deploymentA2 = crypto.randomUUID();
const deploymentB = crypto.randomUUID();
const taskA = crypto.randomUUID();
const taskB = crypto.randomUUID();
const runA = crypto.randomUUID();
const runB = crypto.randomUUID();
const artifactA = crypto.randomUUID();
const artifactB = crypto.randomUUID();
const eventA = crypto.randomUUID();
const eventB = crypto.randomUUID();
const SHARED_PROFILE = "00000000-0000-0000-0000-000000000101";

async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url! });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function withAppRole<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  return withClient(async (client) => {
    await client.query("SET ROLE opencode_app");
    try {
      return await fn(client);
    } finally {
      await client.query("RESET ROLE").catch(() => undefined);
    }
  });
}

async function seedTaskHistory(): Promise<void> {
  await withClient(async (client) => {
    const now = Date.now();
    await client.query(
      "INSERT INTO users (id, email, display_name, created_at) VALUES ($1, $2, 'Tenant A', $3), ($4, $5, 'Tenant B', $3)",
      [userA, `task-a-${userA}@example.com`, now, userB, `task-b-${userB}@example.com`],
    );
    await client.query(
      "INSERT INTO orgs (id, slug, name, kind, created_at) VALUES ($1, $2, 'Task Tenant A', 'team', $3), ($4, $5, 'Task Tenant B', 'team', $3)",
      [tenantA, `task-a-${tenantA.slice(0, 8)}`, now, tenantB, `task-b-${tenantB.slice(0, 8)}`],
    );
    await client.query(
      "INSERT INTO teams (id, org_id, slug, name, is_default, created_at, updated_at) VALUES ($1, $2, 'default', 'Default', TRUE, $3, $3), ($4, $5, 'default', 'Default', TRUE, $3, $3)",
      [teamA, tenantA, now, teamB, tenantB],
    );
    await client.query(
      `INSERT INTO applications (id, org_id, team_id, name, slug, status, visibility, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, 'Task App A', $4, 'live', 'team', $5, $6, $6),
              ($7, $8, $9, 'Task App B', $10, 'live', 'team', $11, $6, $6)`,
      [appA, tenantA, teamA, `task-app-a-${appA.slice(0, 8)}`, userA, now, appB, tenantB, teamB, `task-app-b-${appB.slice(0, 8)}`, userB],
    );
    await client.query(
      `INSERT INTO releases
         (id, org_id, team_id, kind, resource_id, version, content_hash, manifest, status, created_by, created_at, updated_at)
       VALUES
         ($1, $2, $3, 'application', $4, 1, 'hash-a1', '{"image":"a1"}'::jsonb, 'published', $5, $6, $6),
         ($7, $2, $3, 'application', $4, 2, 'hash-a2', '{"image":"a2"}'::jsonb, 'published', $5, $6, $6),
         ($8, $9, $10, 'application', $11, 1, 'hash-b1', '{"image":"b1"}'::jsonb, 'published', $12, $6, $6)`,
      [releaseA1, tenantA, teamA, appA, userA, now, releaseA2, releaseB, tenantB, teamB, appB, userB],
    );
    await client.query(
      `INSERT INTO deployments
         (id, org_id, team_id, app_id, release_id, runtime_profile_id, mode, status, created_by, created_at, updated_at)
       VALUES
         ($1, $2, $3, $4, $5, $6, 'shared', 'running', $7, $8, $8),
         ($9, $2, $3, $4, $10, $6, 'shared', 'running', $7, $8, $8),
         ($11, $12, $13, $14, $15, $6, 'shared', 'running', $16, $8, $8)`,
      [deploymentA1, tenantA, teamA, appA, releaseA1, SHARED_PROFILE, userA, now, deploymentA2, releaseA2, deploymentB, tenantB, teamB, appB, releaseB, userB],
    );
    await client.query(
      `INSERT INTO tasks
         (id, org_id, team_id, app_id, deployment_id, release_id, created_by, state, input, request_id, created_at, updated_at)
       VALUES
         ($1, $2, $3, $4, $5, $6, $7, 'succeeded', '{"prompt":"tenant-a"}'::jsonb, 'req-a', $8, $8),
         ($9, $10, $11, $12, $13, $14, $15, 'queued', '{"prompt":"tenant-b"}'::jsonb, 'req-b', $8, $8)`,
      [taskA, tenantA, teamA, appA, deploymentA1, releaseA1, userA, now, taskB, tenantB, teamB, appB, deploymentB, releaseB, userB],
    );
    await client.query(
      `INSERT INTO task_runs
         (id, org_id, task_id, release_id, state, started_at, ended_at, usage, created_at, updated_at)
       VALUES
         ($1, $2, $3, $4, 'succeeded', $5, $6, '{"cpu_ms":42}'::jsonb, $5, $6),
         ($7, $8, $9, $10, 'queued', NULL, NULL, '{}'::jsonb, $5, $5)`,
      [runA, tenantA, taskA, releaseA1, now - 100, now, runB, tenantB, taskB, releaseB],
    );
    await client.query(
      `INSERT INTO task_artifacts
         (id, run_id, task_id, org_id, kind, storage_ref, sha256, size, created_at)
       VALUES
         ($1, $2, $3, $4, 'report', 's3://tenant-a/report.json', $5, 42, $6),
         ($7, $8, $9, $10, 'report', 's3://tenant-b/report.json', $5, 7, $6)`,
      [artifactA, runA, taskA, tenantA, "a".repeat(64), now, artifactB, runB, taskB, tenantB],
    );
    await client.query(
      `INSERT INTO task_events
         (id, org_id, task_id, run_id, state, reason, actor_type, actor_id, metadata, created_at)
       VALUES
         ($1, $2, $3, $4, 'succeeded', 'run.succeeded', 'service', NULL, '{"lineage":"a"}'::jsonb, $5),
         ($6, $7, $8, NULL, 'queued', 'task.created', 'user', $9, '{"lineage":"b"}'::jsonb, $5)`,
      [eventA, tenantA, taskA, runA, now, eventB, tenantB, taskB, userB],
    );

    // A replacement deployment models rollback/redeploy: the old Task/Run/Artifact
    // retain release A1 and deployment A1 even though current routing moved to A2.
    await client.query("UPDATE deployments SET status = 'stopped', updated_at = $1 WHERE id = $2", [now + 1, deploymentA1]);
    await client.query("UPDATE deployments SET status = 'running', updated_at = $1 WHERE id = $2", [now + 1, deploymentA2]);
  });
}

async function expectPgError(query: Promise<unknown>, code: string): Promise<void> {
  try {
    await query;
    throw new Error(`expected PostgreSQL error ${code}`);
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code);
  }
}

describe.skipIf(!url)("P1 Task/Run/Artifact PostgreSQL lineage and RLS", () => {
  beforeAll(async () => {
    await migratePostgres(url!);
    await seedTaskHistory();
  }, 120_000);

  test("no tenant context sees zero work rows and each tenant cannot read the other's history", async () => {
    await withAppRole(async (client) => {
      for (const table of ["tasks", "task_runs", "task_artifacts", "task_events"]) {
        const none = await client.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM ${table}`);
        expect(none.rows[0]!.c).toBe(0);
      }

      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)", [tenantA, userA]);
        for (const table of ["tasks", "task_runs", "task_artifacts", "task_events"]) {
          const own = await client.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM ${table}`);
          expect(own.rows[0]!.c).toBe(1);
        }
        const bVisibleFromA = await client.query<{ c: number }>("SELECT COUNT(*)::int AS c FROM tasks WHERE id = $1", [taskB]);
        expect(bVisibleFromA.rows[0]!.c).toBe(0);
      } finally {
        await client.query("ROLLBACK");
      }

      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)", [tenantB, userB]);
        for (const table of ["tasks", "task_runs", "task_artifacts", "task_events"]) {
          const aVisibleFromB = await client.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM ${table} WHERE org_id = $1`, [tenantA]);
          expect(aVisibleFromB.rows[0]!.c).toBe(0);
        }
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });

  test("direct SQL verifies task/run/artifact/event lineage survives deployment completion", async () => {
    await withClient(async (client) => {
      const lineage = await client.query<{
        task_release: string;
        run_release: string;
        artifact_task: string;
        artifact_run: string;
        event_state: string;
      }>(
        `SELECT t.release_id AS task_release,
                r.release_id AS run_release,
                a.task_id AS artifact_task,
                a.run_id AS artifact_run,
                e.state AS event_state
           FROM tasks t
           JOIN task_runs r ON r.task_id = t.id AND r.org_id = t.org_id
           JOIN task_artifacts a ON a.task_id = t.id AND a.run_id = r.id AND a.org_id = t.org_id
           JOIN task_events e ON e.task_id = t.id AND e.run_id = r.id AND e.org_id = t.org_id
          WHERE t.id = $1 AND t.org_id = $2`,
        [taskA, tenantA],
      );
      expect(lineage.rows).toEqual([{
        task_release: releaseA1,
        run_release: releaseA1,
        artifact_task: taskA,
        artifact_run: runA,
        event_state: "succeeded",
      }]);
      expect(lineage.rows[0]!.task_release).not.toBe(releaseA2);
    });
  });

  test("task deployment and release binding is immutable", async () => {
    await withClient(async (client) => {
      await expectPgError(
        client.query("UPDATE tasks SET release_id = $1 WHERE id = $2 AND org_id = $3", [releaseA2, taskA, tenantA]),
        "55000",
      );
    });
  });

  test("composite tenant foreign keys reject cross-tenant task ownership", async () => {    await withClient(async (client) => {
      const now = Date.now();
      await expectPgError(
        client.query(
          `INSERT INTO tasks
             (id, org_id, team_id, app_id, deployment_id, release_id, created_by, state, input, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', '{}'::jsonb, $8, $8)`,
          [crypto.randomUUID(), tenantA, teamB, appA, deploymentA1, releaseA1, userA, now],
        ),
        "23503",
      );
      await expectPgError(
        client.query(
          `INSERT INTO tasks
             (id, org_id, team_id, app_id, deployment_id, release_id, created_by, state, input, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', '{}'::jsonb, $8, $8)`,
          [crypto.randomUUID(), tenantA, teamA, appA, deploymentB, releaseA1, userA, now],
        ),
        "23503",
      );
    });
  });

  test("opencode_app cannot update or delete append-only task events", async () => {
    await withAppRole(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)", [tenantA, userA]);
        await expectPgError(
          client.query("UPDATE task_events SET reason = 'tampered' WHERE id = $1", [eventA]),
          "55000",
        );
      } finally {
        await client.query("ROLLBACK");
      }

      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)", [tenantA, userA]);
        await expectPgError(client.query("DELETE FROM task_events WHERE id = $1", [eventA]), "55000");
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });
});

afterAll(async () => {
  if (!url) return;
  await withClient(async (client) => {
    await client.query("DELETE FROM task_events WHERE org_id = ANY($1::text[])", [[tenantA, tenantB]]);
    await client.query("DELETE FROM task_artifacts WHERE org_id = ANY($1::text[])", [[tenantA, tenantB]]);
    await client.query("DELETE FROM task_runs WHERE org_id = ANY($1::text[])", [[tenantA, tenantB]]);
    await client.query("DELETE FROM tasks WHERE org_id = ANY($1::text[])", [[tenantA, tenantB]]);
    // Keep the randomized tenant fixtures. PostgreSQL Releases are append-only, so
    // deleting orgs would cascade into the immutable release guard. CI databases are ephemeral.
  });
});
