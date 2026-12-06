// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import { randomId } from "../lib/crypto";

/**
 * P0-M2 Teams persistence. Team is not a security boundary (org RLS owns isolation); team_admin
 * scope is enforced by the service layer through these lookups.
 */
export interface TeamRow {
  id: string;
  org_id: string;
  slug: string;
  name: string;
  description: string | null;
  is_default: number | boolean;
  created_at: number;
  updated_at: number;
}

export interface TeamMemberRow {
  id: string;
  team_id: string;
  user_id: string;
  role: string;
  created_at: number;
  email?: string;
  display_name?: string;
}

export async function listAllTeams(ctx: AppContext, orgId: string): Promise<TeamRow[]> {
  return ctx.dbPort.all<TeamRow>("SELECT * FROM teams WHERE org_id = ? ORDER BY created_at", [orgId]);
}

export async function listTeamsForUser(ctx: AppContext, orgId: string, userId: string): Promise<TeamRow[]> {
  return ctx.dbPort.all<TeamRow>(
    `SELECT t.* FROM teams t JOIN team_members tm ON tm.team_id = t.id
      WHERE t.org_id = ? AND tm.user_id = ? ORDER BY t.created_at`,
    [orgId, userId],
  );
}

export async function teamMemberCounts(ctx: AppContext, orgId: string): Promise<Map<string, number>> {
  const rows = await ctx.dbPort.all<{ team_id: string; c: number }>(
    "SELECT team_id, COUNT(*) AS c FROM team_members WHERE org_id = ? GROUP BY team_id",
    [orgId],
  );
  return new Map(rows.map((row) => [row.team_id, Number(row.c)]));
}

export async function findTeam(ctx: AppContext, orgId: string, teamId: string): Promise<TeamRow | undefined> {
  return (await ctx.dbPort.get<TeamRow>("SELECT * FROM teams WHERE id = ? AND org_id = ?", [teamId, orgId])) ?? undefined;
}

export async function createTeam(
  ctx: AppContext,
  input: { orgId: string; userId: string; slug: string; name: string; description: string | null; now: number },
): Promise<{ id: string; team: TeamRow }> {
  const id = randomId();
  await ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      await tx.run(
        "INSERT INTO teams (id, org_id, slug, name, description, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, FALSE, ?, ?)",
        [id, input.orgId, input.slug, input.name, input.description, input.now, input.now],
      );
      await tx.run(
        "INSERT INTO team_members (id, org_id, team_id, user_id, role, created_at) VALUES (?, ?, ?, ?, 'team_admin', ?)",
        [randomId(), input.orgId, id, input.userId, input.now],
      );
    },
    { userId: input.userId },
  );
  const team = await findTeam(ctx, input.orgId, id);
  if (!team) throw new Error("team creation failed");
  return { id, team };
}

export async function updateTeam(
  ctx: AppContext,
  input: { orgId: string; teamId: string; name: string | null; description: string | null },
): Promise<void> {
  await ctx.dbPort.run("UPDATE teams SET name = COALESCE(?, name), description = ?, updated_at = ? WHERE id = ? AND org_id = ?", [
    input.name,
    input.description,
    Date.now(),
    input.teamId,
    input.orgId,
  ]);
}

export async function deleteTeam(ctx: AppContext, orgId: string, teamId: string, userId: string): Promise<void> {
  await ctx.dbPort.withTenant(
    orgId,
    (tx) => tx.run("DELETE FROM teams WHERE id = ? AND org_id = ?", [teamId, orgId]),
    { userId },
  );
}

export async function listTeamMembers(ctx: AppContext, orgId: string, teamId: string): Promise<TeamMemberRow[]> {
  return ctx.dbPort.all<TeamMemberRow>(
    `SELECT tm.*, u.email, u.display_name FROM team_members tm JOIN users u ON u.id = tm.user_id
      WHERE tm.team_id = ? AND tm.org_id = ? ORDER BY tm.created_at`,
    [teamId, orgId],
  );
}

export async function findTeamMember(
  ctx: AppContext,
  orgId: string,
  teamId: string,
  userId: string,
): Promise<{ id: string; role: string } | undefined> {
  return (
    (await ctx.dbPort.get<{ id: string; role: string }>(
      "SELECT id, role FROM team_members WHERE team_id = ? AND user_id = ? AND org_id = ?",
      [teamId, userId, orgId],
    )) ?? undefined
  );
}

export async function isTeamAdmin(ctx: AppContext, orgId: string, teamId: string, userId: string): Promise<boolean> {
  return (
    (await ctx.dbPort.get<{ id: string }>(
      "SELECT id FROM team_members WHERE org_id = ? AND team_id = ? AND user_id = ? AND role = 'team_admin'",
      [orgId, teamId, userId],
    )) !== null
  );
}

export async function isTeamMember(ctx: AppContext, orgId: string, teamId: string, userId: string): Promise<boolean> {
  return (
    (await ctx.dbPort.get<{ id: string }>(
      "SELECT id FROM team_members WHERE org_id = ? AND team_id = ? AND user_id = ?",
      [orgId, teamId, userId],
    )) !== null
  );
}

export async function isActiveMemberOfOrg(ctx: AppContext, orgId: string, userId: string): Promise<boolean> {
  return (
    (await ctx.dbPort.get<{ id: string }>(
      "SELECT id FROM memberships WHERE org_id = ? AND user_id = ? AND status = 'active'",
      [orgId, userId],
    )) !== null
  );
}

export async function findActiveOrgMembership(
  ctx: AppContext,
  orgId: string,
  userId: string,
): Promise<{ role: string } | undefined> {
  return (
    (await ctx.dbPort.get<{ role: string }>(
      "SELECT role FROM memberships WHERE org_id = ? AND user_id = ? AND status = 'active'",
      [orgId, userId],
    )) ?? undefined
  );
}

export async function countActiveOrgMembers(ctx: AppContext, orgId: string): Promise<number> {
  const row = await ctx.dbPort.get<{ c: number | string }>(
    "SELECT COUNT(*) AS c FROM memberships WHERE org_id = ? AND status = 'active'",
    [orgId],
  );
  return Number(row?.c ?? 0);
}

export async function userBelongsToAnyTeam(
  ctx: AppContext,
  orgId: string,
  userId: string,
  teamIds: string[],
): Promise<boolean> {
  if (teamIds.length === 0) return false;
  const placeholders = teamIds.map(() => "?").join(",");
  return (
    (await ctx.dbPort.get<{ id: string }>(
      `SELECT id FROM team_members WHERE org_id = ? AND user_id = ? AND team_id IN (${placeholders}) LIMIT 1`,
      [orgId, userId, ...teamIds],
    )) !== null
  );
}
/** Team ids the user belongs to (used by team-scoped model policies / capabilities). */
export async function listTeamIdsForUser(ctx: AppContext, orgId: string, userId: string): Promise<string[]> {
  const rows = await ctx.dbPort.all<{ team_id: string }>(
    "SELECT team_id FROM team_members WHERE org_id = ? AND user_id = ?",
    [orgId, userId],
  );
  return rows.map((row) => row.team_id);
}

/** Team ids where the user holds the team_admin team role. */
export async function listAdminTeamIds(ctx: AppContext, orgId: string, userId: string): Promise<string[]> {
  const rows = await ctx.dbPort.all<{ team_id: string }>(
    "SELECT team_id FROM team_members WHERE org_id = ? AND user_id = ? AND role = 'team_admin'",
    [orgId, userId],
  );
  return rows.map((row) => row.team_id);
}

export async function findDefaultTeam(ctx: AppContext, orgId: string): Promise<TeamRow | undefined> {
  return (
    (await ctx.dbPort.get<TeamRow>("SELECT * FROM teams WHERE org_id = ? AND is_default = TRUE LIMIT 1", [orgId])) ?? undefined
  );
}

export async function upsertTeamMember(
  ctx: AppContext,
  input: { orgId: string; teamId: string; userId: string; role: string; now: number },
): Promise<void> {
  await ctx.dbPort.run(
    `INSERT INTO team_members (id, org_id, team_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (team_id, user_id) DO UPDATE SET role = excluded.role`,
    [randomId(), input.orgId, input.teamId, input.userId, input.role, input.now],
  );
}

export async function deleteTeamMember(ctx: AppContext, id: string): Promise<void> {
  await ctx.dbPort.run("DELETE FROM team_members WHERE id = ?", [id]);
}

export async function countTeamAdmins(ctx: AppContext, teamId: string): Promise<number> {
  const row = await ctx.dbPort.get<{ c: number }>("SELECT COUNT(*) AS c FROM team_members WHERE team_id = ? AND role = 'team_admin'", [
    teamId,
  ]);
  return Number(row?.c ?? 0);
}

export async function countTeamMembers(ctx: AppContext, teamId: string): Promise<number> {
  const row = await ctx.dbPort.get<{ c: number }>("SELECT COUNT(*) AS c FROM team_members WHERE team_id = ?", [teamId]);
  return Number(row?.c ?? 0);
}
