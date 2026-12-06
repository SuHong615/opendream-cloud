// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyRequest } from "fastify";
import type { AppContext } from "../context";
import { hashApiKey, randomId } from "../lib/crypto";
import { canonicalRole, TENANT_ROLES, type TenantRole } from "../lib/permissions";
import { ensureUser, findUserByEmail, teamRoleForOrgRole } from "./identity";

/**
 * SCIM 2.0 persistence and provisioning service.
 *
 * SCIM is the authoritative source for member deactivation, group->team and group->role.
 * A tenant-scoped Bearer token (hash at rest) authenticates every call. Deactivation is one
 * transaction: membership inactive + every session revoked + every API key revoked + JIT team
 * roles reclaimed; capability grants are retained and authorization still requires membership.
 */
export class ScimError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly scimType?: string,
  ) {
    super(message);
    this.name = "ScimError";
  }
}

export interface ScimAuth {
  orgId: string;
  tokenId: string;
}

interface ScimTokenRow {
  id: string;
  org_id: string;
  token_hash: string;
  revoked_at: number | null;
  expires_at: number | null;
}

export interface UserMembershipRow {
  membership_id: string;
  user_id: string;
  role: string;
  membership_status: string;
  email: string;
  display_name: string;
  user_status: string;
  user_created_at: number;
  membership_created_at: number;
}

export interface TeamRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  is_default: number | boolean;
  created_at: number;
  updated_at: number;
}

export interface TeamMemberRow {
  team_id: string;
  user_id: string;
  email: string;
}

const USER_SELECT = `SELECT m.id AS membership_id, m.user_id, m.role, m.status AS membership_status, u.email, u.display_name,
            u.status AS user_status, u.created_at AS user_created_at, m.created_at AS membership_created_at
       FROM memberships m JOIN users u ON u.id = m.user_id`;

export async function authenticateScimToken(ctx: AppContext, request: FastifyRequest): Promise<ScimAuth> {
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) {
    throw new ScimError(401, "Bearer token required");
  }
  const plaintext = header.slice("Bearer ".length).trim();
  if (!plaintext.startsWith("ocs_")) throw new ScimError(401, "Invalid SCIM token");
  const hash = hashApiKey(ctx.env.APIKEY_PEPPER, plaintext);
  const row = await ctx.dbPort.runWithScope({ scimTokenHash: hash }, () =>
    ctx.dbPort.get<ScimTokenRow>("SELECT * FROM scim_tokens WHERE token_hash = ?", [hash]),
  );
  if (!row || row.revoked_at !== null) throw new ScimError(401, "Invalid or revoked SCIM token");
  if (row.expires_at !== null && row.expires_at <= Date.now()) throw new ScimError(401, "SCIM token expired");
  // Every service call below enters the token's tenant scope explicitly via withTenant(); do not
  // rely on AsyncLocalStorage here because the token lookup itself runs in a nested scope.
  return { orgId: row.org_id, tokenId: row.id };
}

export async function listUserMemberships(ctx: AppContext, orgId: string): Promise<UserMembershipRow[]> {
  return ctx.dbPort.withTenant(
    orgId,
    (tx) => tx.all<UserMembershipRow>(`${USER_SELECT} WHERE m.org_id = ? ORDER BY m.created_at`, [orgId]),
    { userId: undefined },
  );
}

export async function findUserMembership(
  ctx: AppContext,
  orgId: string,
  userId: string,
): Promise<UserMembershipRow | undefined> {
  return (
    (await ctx.dbPort.withTenant(
      orgId,
      (tx) => tx.get<UserMembershipRow>(`${USER_SELECT} WHERE m.org_id = ? AND m.user_id = ?`, [orgId, userId]),
      { userId },
    )) ?? undefined
  );
}

export async function groupsOfUser(
  ctx: AppContext,
  orgId: string,
  userId: string,
): Promise<Array<{ value: string; display: string }>> {
  const rows = await ctx.dbPort.withTenant(
    orgId,
    (tx) =>
      tx.all<{ id: string; name: string }>(
        `SELECT t.id, t.name FROM team_members tm JOIN teams t ON t.id = tm.team_id
          WHERE tm.org_id = ? AND tm.user_id = ? ORDER BY t.created_at`,
        [orgId, userId],
      ),
    { userId },
  );
  return rows.map((row) => ({ value: row.id, display: row.name }));
}

export function parseScimRole(value: unknown): TenantRole | undefined {
  if (typeof value !== "string") return undefined;
  const canonical = canonicalRole(value);
  return canonical && (TENANT_ROLES as readonly string[]).includes(canonical) ? canonical : undefined;
}

async function defaultTeamId(ctx: AppContext, orgId: string): Promise<string | undefined> {
  return (
    await ctx.dbPort.withTenant(
      orgId,
      (tx) => tx.get<{ id: string }>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE LIMIT 1", [orgId]),
      { userId: undefined },
    )
  )?.id;
}

export async function provisionScimUser(
  ctx: AppContext,
  input: { orgId: string; userName: string; displayName?: string; role: TenantRole; active: boolean },
): Promise<UserMembershipRow> {
  const existingUser = await findUserByEmail(ctx.dbPort, input.userName);
  if (existingUser && (await findUserMembership(ctx, input.orgId, existingUser.id))) {
    throw new ScimError(409, "user already exists", "uniqueness");
  }
  const now = Date.now();
  const userId = await ensureUser(ctx.dbPort, {
    email: input.userName,
    displayName: input.displayName,
    now,
  });
  await ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      await tx.run(
        "INSERT INTO memberships (id, org_id, user_id, role, status, joined_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [randomId(), input.orgId, userId, input.role, input.active ? "active" : "inactive", now, now],
      );
      if (input.active) {
        const team = await tx.get<{ id: string }>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE LIMIT 1", [input.orgId]);
        if (team) {
          await tx.run(
            `INSERT INTO team_members (id, org_id, team_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (team_id, user_id) DO NOTHING`,
            [randomId(), input.orgId, team.id, userId, teamRoleForOrgRole(input.role), now],
          );
        }
      }
    },
    { userId },
  );
  const row = await findUserMembership(ctx, input.orgId, userId);
  if (!row) throw new ScimError(500, "user provisioning failed");
  return row;
}

async function deactivateUser(ctx: AppContext, orgId: string, userId: string): Promise<void> {
  const now = Date.now();
  await ctx.dbPort.withTenant(
    orgId,
    async (tx) => {
      await tx.run("UPDATE memberships SET status = 'inactive' WHERE org_id = ? AND user_id = ?", [orgId, userId]);
      await tx.run("UPDATE sessions SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL", [now, orgId, userId]);
      await tx.run("UPDATE api_keys SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL", [now, orgId, userId]);
      await tx.run("DELETE FROM team_members WHERE org_id = ? AND user_id = ?", [orgId, userId]);
    },
    { userId },
  );
}

async function reactivateUser(ctx: AppContext, orgId: string, userId: string): Promise<void> {
  const now = Date.now();
  await ctx.dbPort.withTenant(
    orgId,
    async (tx) => {
      await tx.run("UPDATE memberships SET status = 'active', joined_at = COALESCE(joined_at, ?) WHERE org_id = ? AND user_id = ?", [
        now,
        orgId,
        userId,
      ]);
      const team = await tx.get<{ id: string }>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE LIMIT 1", [orgId]);
      if (team) {
        await tx.run(
          `INSERT INTO team_members (id, org_id, team_id, user_id, role, created_at) VALUES (?, ?, ?, ?, 'viewer', ?)
           ON CONFLICT (team_id, user_id) DO NOTHING`,
          [randomId(), orgId, team.id, userId, now],
        );
      }
    },
    { userId },
  );
}

export async function updateScimUser(
  ctx: AppContext,
  input: { orgId: string; userId: string; active?: boolean; displayName?: string; role?: TenantRole },
): Promise<UserMembershipRow> {
  const row = await findUserMembership(ctx, input.orgId, input.userId);
  if (!row) throw new ScimError(404, "user not found");
  if (input.active === false) await deactivateUser(ctx, input.orgId, input.userId);
  else if (input.active === true) await reactivateUser(ctx, input.orgId, input.userId);
  if (input.displayName) {
    await ctx.dbPort.withTenant(
      input.orgId,
      (tx) => tx.run("UPDATE users SET display_name = ? WHERE id = ?", [input.displayName, input.userId]),
      { userId: input.userId },
    );
  }
  if (input.role) {
    const changed = (canonicalRole(row.role) ?? "viewer") !== input.role;
    await ctx.dbPort.withTenant(
      input.orgId,
      async (tx) => {
        await tx.run("UPDATE memberships SET role = ? WHERE org_id = ? AND user_id = ?", [input.role, input.orgId, input.userId]);
        // Role change (including downgrade) invalidates existing browser sessions.
        if (changed) {
          await tx.run("UPDATE sessions SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL", [
            Date.now(),
            input.orgId,
            input.userId,
          ]);
        }
      },
      { userId: input.userId },
    );
  }
  const updated = await findUserMembership(ctx, input.orgId, input.userId);
  if (!updated) throw new ScimError(404, "user not found");
  return updated;
}

export async function deleteScimUser(ctx: AppContext, orgId: string, userId: string): Promise<void> {
  const row = await findUserMembership(ctx, orgId, userId);
  if (!row) throw new ScimError(404, "user not found");
  await deactivateUser(ctx, orgId, userId);
}

export async function listGroups(
  ctx: AppContext,
  orgId: string,
): Promise<{ teams: TeamRow[]; members: TeamMemberRow[] }> {
  return ctx.dbPort.withTenant(
    orgId,
    async (tx) => {
      const teams = await tx.all<TeamRow>("SELECT * FROM teams WHERE org_id = ? ORDER BY created_at", [orgId]);
      const members = await tx.all<TeamMemberRow>(
        `SELECT tm.team_id, tm.user_id, u.email FROM team_members tm JOIN users u ON u.id = tm.user_id WHERE tm.org_id = ?`,
        [orgId],
      );
      return { teams, members };
    },
    { userId: undefined },
  );
}

export async function findGroup(
  ctx: AppContext,
  orgId: string,
  groupId: string,
): Promise<{ team: TeamRow; members: TeamMemberRow[] } | undefined> {
  return ctx.dbPort.withTenant(
    orgId,
    async (tx) => {
      const team = await tx.get<TeamRow>("SELECT * FROM teams WHERE id = ? AND org_id = ?", [groupId, orgId]);
      if (!team) return undefined;
      const members = await tx.all<TeamMemberRow>(
        "SELECT tm.team_id, tm.user_id, u.email FROM team_members tm JOIN users u ON u.id = tm.user_id WHERE tm.org_id = ? AND tm.team_id = ?",
        [orgId, groupId],
      );
      return { team, members };
    },
    { userId: undefined },
  );
}

function slugify(value: string): string {
  const base = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  return base || `group-${randomId().slice(0, 8)}`;
}

async function applyGroupRoleMapping(
  ctx: AppContext,
  orgId: string,
  idpGroup: string,
  userId: string,
  teamId: string,
): Promise<void> {
  const mapping = await ctx.dbPort.withTenant(
    orgId,
    (tx) => tx.get<{ role: string; team_id: string | null }>("SELECT role, team_id FROM group_role_map WHERE org_id = ? AND idp_group = ?", [
      orgId,
      idpGroup,
    ]),
    { userId },
  );
  const role = mapping ? (canonicalRole(mapping.role) ?? "viewer") : undefined;
  await ctx.dbPort.withTenant(
    orgId,
    async (tx) => {
      await tx.run(
        `INSERT INTO team_members (id, org_id, team_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (team_id, user_id) DO UPDATE SET role = excluded.role`,
        [randomId(), orgId, teamId, userId, role ? teamRoleForOrgRole(role) : "member", Date.now()],
      );
      if (mapping?.team_id && mapping.team_id !== teamId) {
        await tx.run(
          `INSERT INTO team_members (id, org_id, team_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (team_id, user_id) DO UPDATE SET role = excluded.role`,
          [randomId(), orgId, mapping.team_id, userId, teamRoleForOrgRole(role ?? "viewer"), Date.now()],
        );
      }
      if (role) await tx.run("UPDATE memberships SET role = ? WHERE org_id = ? AND user_id = ?", [role, orgId, userId]);
    },
    { userId },
  );
}

export async function createScimGroup(
  ctx: AppContext,
  input: { orgId: string; displayName: string; memberIds: string[] },
): Promise<{ team: TeamRow; members: TeamMemberRow[] }> {
  const now = Date.now();
  const teamId = randomId();
  const slug = `${slugify(input.displayName)}-${teamId.slice(0, 4)}`;
  await ctx.dbPort.withTenant(
    input.orgId,
    (tx) =>
      tx.run(
        "INSERT INTO teams (id, org_id, slug, name, description, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, FALSE, ?, ?)",
        [teamId, input.orgId, slug, input.displayName, now, now],
      ),
    { userId: undefined },
  );
  for (const memberId of input.memberIds) {
    const membership = await findUserMembership(ctx, input.orgId, memberId);
    if (!membership) throw new ScimError(400, `member ${memberId} is not an active organization member`, "invalidValue");
    await applyGroupRoleMapping(ctx, input.orgId, input.displayName, memberId, teamId);
  }
  const result = await findGroup(ctx, input.orgId, teamId);
  if (!result) throw new ScimError(500, "group creation failed");
  return result;
}

export async function patchScimGroup(
  ctx: AppContext,
  input: {
    orgId: string;
    groupId: string;
    displayName?: string;
    addMemberIds?: string[];
    removeMemberIds?: string[];
  },
): Promise<{ team: TeamRow; members: TeamMemberRow[] }> {
  const existing = await findGroup(ctx, input.orgId, input.groupId);
  if (!existing) throw new ScimError(404, "group not found");
  let displayName = input.displayName ?? existing.team.name;
  if (input.displayName) {
    await ctx.dbPort.withTenant(
      input.orgId,
      (tx) => tx.run("UPDATE teams SET name = ?, updated_at = ? WHERE id = ?", [displayName, Date.now(), input.groupId]),
      { userId: undefined },
    );
  }
  for (const userId of input.removeMemberIds ?? []) {
    await ctx.dbPort.withTenant(
      input.orgId,
      (tx) => tx.run("DELETE FROM team_members WHERE team_id = ? AND user_id = ?", [input.groupId, userId]),
      { userId: undefined },
    );
  }
  for (const userId of input.addMemberIds ?? []) {
    const membership = await findUserMembership(ctx, input.orgId, userId);
    if (!membership) throw new ScimError(400, `member ${userId} is not an organization member`, "invalidValue");
    await applyGroupRoleMapping(ctx, input.orgId, displayName, userId, input.groupId);
  }
  const result = await findGroup(ctx, input.orgId, input.groupId);
  if (!result) throw new ScimError(404, "group not found");
  return result;
}

export async function deleteScimGroup(ctx: AppContext, orgId: string, groupId: string): Promise<void> {
  const existing = await findGroup(ctx, orgId, groupId);
  if (!existing) throw new ScimError(404, "group not found");
  if (Boolean(existing.team.is_default)) throw new ScimError(400, "the default team cannot be deleted", "invalidValue");
  try {
    await ctx.dbPort.withTenant(orgId, (tx) => tx.run("DELETE FROM teams WHERE id = ? AND org_id = ?", [groupId, orgId]), {
      userId: undefined,
    });
  } catch {
    throw new ScimError(409, "group is still referenced by tenant resources", "mutability");
  }
}

/** Used by tests/ops: resolve the default team without leaking SQL into routes. */
export async function scimDefaultTeam(ctx: AppContext, orgId: string): Promise<string | undefined> {
  return defaultTeamId(ctx, orgId);
}
