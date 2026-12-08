// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import { randomId } from "../lib/crypto";

export type ApplicationStatus = "draft" | "building" | "testing" | "released" | "live" | "suspended" | "retired";
export type ApplicationVisibility = "private" | "team" | "org";

export interface ApplicationRow {
  id: string;
  org_id: string;
  team_id: string;
  name: string;
  slug: string;
  description: string | null;
  status: ApplicationStatus;
  visibility: ApplicationVisibility;
  owner_user_id: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

export interface ApplicationListFilter {
  q?: string;
  statuses?: ApplicationStatus[];
  teamIds?: string[];
  userId?: string;
  grantedToUserId?: string;
  includeAllTeams?: boolean;
  includeOrgVisibility?: boolean;
  /** Work scope only exposes applications that have at least one published Release. */
  requirePublishedApplicationRelease?: boolean;
}

const APPLICATION_STATUS_ORDER: readonly ApplicationStatus[] = [
  "draft",
  "building",
  "testing",
  "released",
  "live",
  "suspended",
  "retired",
];

/** Frozen linear application lifecycle. Repeating the current state is idempotent. */
export function applicationStatusTransitionAllowed(
  from: ApplicationStatus,
  to: ApplicationStatus,
): boolean {
  if (from === to) return true;
  const index = APPLICATION_STATUS_ORDER.indexOf(from);
  return index >= 0 && APPLICATION_STATUS_ORDER[index + 1] === to;
}

export function applicationNextStatus(status: ApplicationStatus): ApplicationStatus | null {
  const index = APPLICATION_STATUS_ORDER.indexOf(status);
  return index >= 0 ? APPLICATION_STATUS_ORDER[index + 1] ?? null : null;
}

export async function findApplication(ctx: AppContext, orgId: string, id: string): Promise<ApplicationRow | null> {
  return ctx.dbPort.get<ApplicationRow>("SELECT * FROM applications WHERE org_id = ? AND id = ?", [orgId, id]);
}

export async function hasPublishedApplicationRelease(
  ctx: AppContext,
  orgId: string,
  applicationId: string,
): Promise<boolean> {
  const row = await ctx.dbPort.get<{ present: number }>(
    "SELECT 1 AS present FROM releases WHERE org_id = ? AND kind = 'application' AND resource_id = ? AND status = 'published' LIMIT 1",
    [orgId, applicationId],
  );
  return row !== null;
}

export async function findApplicationBySlug(ctx: AppContext, orgId: string, slug: string): Promise<ApplicationRow | null> {
  return ctx.dbPort.get<ApplicationRow>("SELECT * FROM applications WHERE org_id = ? AND slug = ?", [orgId, slug]);
}

export async function listApplications(
  ctx: AppContext,
  orgId: string,
  filter: ApplicationListFilter,
  offset = 0,
  limit = 20,
): Promise<{ rows: ApplicationRow[]; nextOffset: number | null }> {
  const where = ["a.org_id = ?"];
  const params: unknown[] = [orgId];
  if (filter.q) {
    where.push("(a.name LIKE ? OR a.slug LIKE ?)");
    params.push(`%${filter.q}%`, `%${filter.q}%`);
  }
  if (filter.statuses?.length) {
    where.push(`a.status IN (${filter.statuses.map(() => "?").join(",")})`);
    params.push(...filter.statuses);
  }
  if (!filter.includeAllTeams) {
    if (!filter.teamIds || filter.teamIds.length === 0) return { rows: [], nextOffset: null };
    const teamScope = `a.team_id IN (${filter.teamIds.map(() => "?").join(",")})`;
    where.push(filter.includeOrgVisibility ? `(${teamScope} OR a.visibility = 'org')` : teamScope);
    params.push(...filter.teamIds);
    if (filter.userId) {
      where.push("(a.visibility <> 'private' OR a.owner_user_id = ?)");
      params.push(filter.userId);
    }
  }
  if (filter.requirePublishedApplicationRelease) {
    where.push(
      `EXISTS (SELECT 1 FROM releases r
               WHERE r.org_id = a.org_id AND r.kind = 'application' AND r.resource_id = a.id
                 AND r.status = 'published')`,
    );
  }
  if (filter.grantedToUserId) {
    where.push(
      `EXISTS (SELECT 1 FROM app_entitlements e
               WHERE e.org_id = a.org_id AND e.app_id = a.id AND e.team_id = a.team_id
                 AND e.user_id = ?
                 AND e.state = 'approved' AND (e.expires_at IS NULL OR e.expires_at > ?))`,
    );
    params.push(filter.grantedToUserId, Date.now());
  }
  params.push(limit + 1, offset);
  const rows = await ctx.dbPort.all<ApplicationRow>(
    `SELECT a.* FROM applications a WHERE ${where.join(" AND ")}
      ORDER BY a.updated_at DESC, a.id DESC LIMIT ? OFFSET ?`,
    params,
  );
  const more = rows.length > limit;
  return { rows: more ? rows.slice(0, limit) : rows, nextOffset: more ? offset + limit : null };
}

export async function insertApplication(
  ctx: AppContext,
  input: {
    orgId: string;
    teamId: string;
    name: string;
    slug: string;
    description: string | null;
    visibility: ApplicationVisibility;
    ownerUserId: string;
    now: number;
  },
): Promise<ApplicationRow> {
  const id = randomId();
  await ctx.dbPort.withTenant(
    input.orgId,
    (tx) =>
      tx.run(
        `INSERT INTO applications
          (id, org_id, team_id, name, slug, description, status, visibility, owner_user_id, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)`,
        [
          id,
          input.orgId,
          input.teamId,
          input.name,
          input.slug,
          input.description,
          input.visibility,
          input.ownerUserId,
          input.ownerUserId,
          input.now,
          input.now,
        ],
      ),
    { userId: input.ownerUserId },
  );
  const row = await findApplication(ctx, input.orgId, id);
  if (!row) throw new Error("application insert failed");
  return row;
}

export async function updateApplication(
  ctx: AppContext,
  input: {
    orgId: string;
    id: string;
    name?: string;
    description?: string | null;
    visibility?: ApplicationVisibility;
    status?: ApplicationStatus;
    teamId?: string;
    actorId: string;
    now: number;
  },
): Promise<ApplicationRow | null> {
  return ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      const current = await tx.get<ApplicationRow>(
        "SELECT * FROM applications WHERE org_id = ? AND id = ?",
        [input.orgId, input.id],
      );
      if (!current) return null;
      const nextStatus = input.status ?? current.status;
      if (!applicationStatusTransitionAllowed(current.status, nextStatus)) return null;
      const result = await tx.run(
        `UPDATE applications
            SET name = ?, description = ?, visibility = ?, status = ?, team_id = ?, updated_at = ?
          WHERE org_id = ? AND id = ? AND status = ?`,
        [
          input.name ?? current.name,
          input.description === undefined ? current.description : input.description,
          input.visibility ?? current.visibility,
          nextStatus,
          input.teamId ?? current.team_id,
          input.now,
          input.orgId,
          input.id,
          current.status,
        ],
      );
      if (result.changes !== 1) return null;
      return tx.get<ApplicationRow>("SELECT * FROM applications WHERE org_id = ? AND id = ?", [input.orgId, input.id]);
    },
    { userId: input.actorId },
  );
}

const DEFAULT_APP_QUOTA = 20;

export async function applicationQuota(
  ctx: AppContext,
  orgId: string,
  teamId: string,
): Promise<{ teamUsed: number; orgUsed: number; teamLimit: number; orgLimit: number }> {
  const [teamQuota, orgQuota, counts] = await Promise.all([
    ctx.dbPort.get<{ apps: number | string }>(
      "SELECT apps FROM team_quotas WHERE org_id = ? AND team_id = ?",
      [orgId, teamId],
    ),
    ctx.dbPort.get<{ apps: number | string }>(
      "SELECT apps FROM org_quotas WHERE org_id = ?",
      [orgId],
    ),
    countLiveApplications(ctx, orgId, teamId),
  ]);
  // Quota rows are optional for legacy tenants; their database defaults are the effective limits.
  return {
    teamUsed: counts.team,
    orgUsed: counts.org,
    teamLimit: Number(teamQuota?.apps ?? DEFAULT_APP_QUOTA),
    orgLimit: Number(orgQuota?.apps ?? DEFAULT_APP_QUOTA),
  };
}

export async function countLiveApplications(
  ctx: AppContext,
  orgId: string,
  teamId: string,
): Promise<{ team: number; org: number }> {
  const [team, org] = await Promise.all([
    ctx.dbPort.get<{ c: number | string }>(
      "SELECT COUNT(*) AS c FROM applications WHERE org_id = ? AND team_id = ? AND status <> 'retired'",
      [orgId, teamId],
    ),
    ctx.dbPort.get<{ c: number | string }>(
      "SELECT COUNT(*) AS c FROM applications WHERE org_id = ? AND status <> 'retired'",
      [orgId],
    ),
  ]);
  return { team: Number(team?.c ?? 0), org: Number(org?.c ?? 0) };
}
