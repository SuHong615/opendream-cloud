// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { Client } from "pg";

/**
 * P0-M1 Team backfill (idempotent, re-runnable).
 *
 *   1. every org gets one `teams` row (slug='default', is_default=true)
 *   2. memberships become team_members: owner/admin -> team_admin, others -> viewer
 *   3. workspaces / usage_records / api_keys / model_policies point team_id at the default team
 *   4. platform-level model_providers (org_id IS NULL) keep team_id NULL
 *
 * Runs with the migration/platform role (BYPASSRLS); the application role must not need
 * cross-tenant UPDATE privilege.
 */
export interface BackfillResult {
  orgs: number;
  members: number;
  workspaces: number;
  usageRecords: number;
  apiKeys: number;
  modelPolicies: number;
}

export async function backfillTeams(client: Client): Promise<BackfillResult> {
  const orgs = (await client.query<{ id: string }>("SELECT id FROM orgs ORDER BY created_at")).rows;
  const result: BackfillResult = { orgs: orgs.length, members: 0, workspaces: 0, usageRecords: 0, apiKeys: 0, modelPolicies: 0 };
  for (const org of orgs) {
    const now = Date.now();
    const team = await client.query<{ id: string }>(
      `INSERT INTO teams (id, org_id, slug, name, description, is_default, created_at, updated_at)
       VALUES ($1, $2, 'default', 'Default', 'Default team', TRUE, $3, $3)
       ON CONFLICT (org_id, slug) DO UPDATE
         SET is_default = TRUE, updated_at = EXCLUDED.updated_at
       RETURNING id`,
      [crypto.randomUUID(), org.id, now],
    );
    const teamId = team.rows[0]!.id;
    // Exactly one default team per org.
    await client.query("UPDATE teams SET is_default = FALSE WHERE org_id = $1 AND id <> $2", [org.id, teamId]);

    const members = await client.query(
      `INSERT INTO team_members (id, org_id, team_id, user_id, role, created_at)
       SELECT gen_random_uuid()::text, m.org_id, $2::text, m.user_id,
              CASE WHEN m.role IN ('owner','admin') THEN 'team_admin' ELSE 'viewer' END,
              $3::bigint
       FROM memberships m
       WHERE m.org_id = $1 AND m.status = 'active'
       ON CONFLICT (team_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [org.id, teamId, now],
    );
    result.members += members.rowCount ?? 0;

    const workspaces = await client.query("UPDATE workspaces SET team_id = $2 WHERE org_id = $1 AND team_id IS NULL", [org.id, teamId]);
    result.workspaces += workspaces.rowCount ?? 0;
    const usage = await client.query("UPDATE usage_records SET team_id = $2 WHERE org_id = $1 AND team_id IS NULL", [org.id, teamId]);
    result.usageRecords += usage.rowCount ?? 0;
    const apiKeys = await client.query("UPDATE api_keys SET team_id = $2 WHERE org_id = $1 AND team_id IS NULL", [org.id, teamId]);
    result.apiKeys += apiKeys.rowCount ?? 0;
    const policies = await client.query("UPDATE model_policies SET team_id = $2 WHERE org_id = $1 AND team_id IS NULL", [org.id, teamId]);
    result.modelPolicies += policies.rowCount ?? 0;
  }
  // Platform-level providers are shared by all tenants and must not belong to a team.
  await client.query("UPDATE model_providers SET team_id = NULL WHERE org_id IS NULL AND team_id IS NOT NULL");
  return result;
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url?.startsWith("postgres")) {
    console.error("DATABASE_URL must be a postgres:// or postgresql:// URL");
    process.exit(1);
  }
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
    const result = await backfillTeams(client);
    await client.query("COMMIT");
    console.log(`[backfill-teams] orgs=${result.orgs} members=${result.members} workspaces=${result.workspaces} usage=${result.usageRecords} api_keys=${result.apiKeys} policies=${result.modelPolicies}`);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    console.error("[backfill-teams] failed", error);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
