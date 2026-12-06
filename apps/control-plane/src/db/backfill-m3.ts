// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { createDatabasePort, type DatabasePort } from "./port";

/**
 * P0-M3 backfills (idempotent, re-runnable).
 *
 *   1. legacy membership roles are normalized: owner/admin -> org_admin, member -> builder.
 *      The legacy values stay accepted by the CHECK constraint for one release so an online
 *      rollback keeps working.
 *   2. `usage_records.team_id` NULL rows are attributed to the workspace team when available,
 *      otherwise to the tenant default team, so cost attribution is 100% from day one.
 *
 * Run with the migration/platform role (BYPASSRLS); the request role must not need cross-tenant
 * UPDATE privilege.
 */

export interface RoleBackfillResult {
  orgAdmins: number;
  builders: number;
}

export async function backfillLegacyRoles(db: DatabasePort): Promise<RoleBackfillResult> {
  const admins = await db.run("UPDATE memberships SET role = 'org_admin' WHERE role IN ('owner','admin')");
  const builders = await db.run("UPDATE memberships SET role = 'builder' WHERE role = 'member'");
  return { orgAdmins: admins.changes, builders: builders.changes };
}

export interface UsageTeamBackfillResult {
  updated: number;
}

export async function backfillUsageTeam(db: DatabasePort): Promise<UsageTeamBackfillResult> {
  const result = await db.run(
    `UPDATE usage_records SET team_id = COALESCE(
       (SELECT w.team_id FROM workspaces w WHERE w.id = usage_records.workspace_id AND w.team_id IS NOT NULL),
       (SELECT t.id FROM teams t WHERE t.org_id = usage_records.org_id AND t.is_default = TRUE LIMIT 1)
     )
     WHERE team_id IS NULL`,
  );
  return { updated: result.changes };
}

if (import.meta.main) {
  const url = process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL;
  if (!url?.startsWith("postgres")) {
    console.error("DATABASE_MIGRATION_URL / DATABASE_URL must be a postgres:// or postgresql:// URL");
    process.exit(1);
  }
  const port = await createDatabasePort({ url });
  try {
    const roles = await backfillLegacyRoles(port);
    const usage = await backfillUsageTeam(port);
    console.log(
      `[backfill-m3] roles: org_admin=${roles.orgAdmins} builder=${roles.builders}; usage team_id=${usage.updated}`,
    );
  } catch (error) {
    console.error("[backfill-m3] failed", error);
    process.exitCode = 1;
  } finally {
    await port.close();
  }
}
