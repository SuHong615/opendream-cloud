// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import type { Principal } from "../types";
import { ApiError, conflict, notFound } from "../lib/errors";
import { canonicalRole } from "../lib/permissions";
import { auditFromRequest } from "../services/audit";
import { findUserByEmail } from "../services/identity";
import { requirePermission } from "../services/authz";
import {
  countTeamAdmins,
  countTeamMembers,
  createTeam,
  deleteTeam,
  deleteTeamMember,
  findTeam,
  findTeamMember,
  isActiveMemberOfOrg,
  isTeamAdmin,
  isTeamMember,
  listAllTeams,
  listTeamMembers,
  listTeamsForUser,
  teamMemberCounts,
  updateTeam,
  upsertTeamMember,
  type TeamMemberRow,
  type TeamRow,
} from "../repositories/teams";
import { currentRequestId, parseInput, requireCsrf, requireSession } from "./shared";

/**
 * Teams HTTP API (P0-M2, M1 only created the tables).
 *
 * Team is NOT a security boundary; org RLS still owns isolation. `team_admin` can manage only
 * teams where it holds the team_admin team role; the org default team cannot be deleted.
 */
function serializeTeam(row: TeamRow, memberCount: number) {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    is_default: Boolean(row.is_default),
    member_count: memberCount,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

async function requireTeamAccess(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  teamId: string,
  mode: "read" | "manage",
): Promise<TeamRow> {
  const team = await findTeam(ctx, principal.orgId, teamId);
  if (!team) throw notFound("team not found");
  if (mode === "manage") {
    if (!(await isTeamAdmin(ctx, principal.orgId, teamId, principal.userId))) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "authz.denied",
        resourceType: "team",
        resourceId: teamId,
        outcome: "denied",
        detail: { permission: "team.manage.own", role: principal.role },
      });
      throw new ApiError({ code: "forbidden", status: 403, message: "team_admin of this team required" });
    }
    return team;
  }
  if (canonicalRole(principal.role) === "org_admin" || (await isTeamMember(ctx, principal.orgId, teamId, principal.userId))) return team;
  auditFromRequest(ctx, {
    request,
    principal,
    action: "authz.denied",
    resourceType: "team",
    resourceId: teamId,
    outcome: "denied",
    detail: { permission: "team.read.member", role: principal.role },
  });
  throw new ApiError({ code: "forbidden", status: 403, message: "team membership required" });
}

export function registerTeamRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get("/api/v1/teams", async (request) => {
    const principal = await requireSession(ctx, request);
    const rows =
      canonicalRole(principal.role) === "org_admin"
        ? await listAllTeams(ctx, principal.orgId)
        : await listTeamsForUser(ctx, principal.orgId, principal.userId);
    const counts = await teamMemberCounts(ctx, principal.orgId);
    return {
      items: rows.map((row) => serializeTeam(row, counts.get(row.id) ?? 0)),
      next_cursor: null,
      request_id: currentRequestId(request),
    };
  });

  app.post("/api/v1/teams", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "team.manage", { type: "team" });
    const body = parseInput(
      z.object({
        name: z.string().min(1).max(120),
        slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/u).optional(),
        description: z.string().max(500).optional(),
      }),
      request.body ?? {},
    );
    const now = Date.now();
    const slug = body.slug ?? `team-${crypto.randomUUID().slice(0, 8)}`;
    let created: { id: string; team: TeamRow };
    try {
      created = await createTeam(ctx, {
        orgId: principal.orgId,
        userId: principal.userId,
        slug,
        name: body.name,
        description: body.description ?? null,
        now,
      });
    } catch {
      throw conflict("team slug already exists", "ws_quota_exceeded");
    }
    auditFromRequest(ctx, {
      request,
      principal,
      action: "team.create",
      resourceType: "team",
      resourceId: created.id,
      outcome: "success",
      detail: { name: body.name, slug },
    });
    return reply.code(201).send(serializeTeam(created.team, 1));
  });

  app.patch("/api/v1/teams/:teamId", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { teamId } = parseInput(z.object({ teamId: z.string().uuid() }), request.params, "params");
    const team = await requireTeamAccess(ctx, request, principal, teamId, "manage");
    const body = parseInput(
      z.object({ name: z.string().min(1).max(120).optional(), description: z.string().max(500).nullish() }),
      request.body ?? {},
    );
    await updateTeam(ctx, {
      orgId: principal.orgId,
      teamId,
      name: body.name ?? null,
      description: body.description === undefined ? team.description : body.description,
    });
    auditFromRequest(ctx, {
      request,
      principal,
      action: "team.update",
      resourceType: "team",
      resourceId: teamId,
      outcome: "success",
      detail: { fields: Object.keys(body) },
    });
    const updated = await findTeam(ctx, principal.orgId, teamId);
    return serializeTeam(updated!, await countTeamMembers(ctx, teamId));
  });

  app.delete("/api/v1/teams/:teamId", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { teamId } = parseInput(z.object({ teamId: z.string().uuid() }), request.params, "params");
    const team = await requireTeamAccess(ctx, request, principal, teamId, "manage");
    if (Boolean(team.is_default)) throw conflict("the default team cannot be deleted", "workspace_not_ready");
    try {
      await deleteTeam(ctx, principal.orgId, teamId, principal.userId);
    } catch {
      throw conflict("team is still referenced by tenant resources", "workspace_not_ready");
    }
    auditFromRequest(ctx, {
      request,
      principal,
      action: "team.delete",
      resourceType: "team",
      resourceId: teamId,
      outcome: "success",
      detail: { name: team.name },
    });
    return reply.code(204).send();
  });

  app.get("/api/v1/teams/:teamId/members", async (request) => {
    const principal = await requireSession(ctx, request);
    const { teamId } = parseInput(z.object({ teamId: z.string().uuid() }), request.params, "params");
    await requireTeamAccess(ctx, request, principal, teamId, "read");
    const rows = await listTeamMembers(ctx, principal.orgId, teamId);
    return {
      items: rows.map((row) => ({
        id: row.id,
        team_id: row.team_id,
        user_id: row.user_id,
        role: row.role,
        email: row.email,
        display_name: row.display_name,
        created_at: new Date(row.created_at).toISOString(),
      })),
      next_cursor: null,
      request_id: currentRequestId(request),
    };
  });

  app.post("/api/v1/teams/:teamId/members", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { teamId } = parseInput(z.object({ teamId: z.string().uuid() }), request.params, "params");
    await requireTeamAccess(ctx, request, principal, teamId, "manage");
    const body = parseInput(
      z.object({
        user_id: z.string().uuid().optional(),
        email: z.string().email().optional(),
        role: z.enum(["team_admin", "lead", "member", "viewer"]).default("member"),
      }),
      request.body ?? {},
    );
    if (!body.user_id && !body.email) throw new ApiError({ code: "validation_failed", message: "user_id or email required" });
    let resolved = body.user_id;
    if (!resolved) {
      const user = await findUserByEmail(ctx.dbPort, body.email!);
      if (!user) throw notFound("user not found");
      resolved = user.id;
    }
    const userId: string = resolved;
    if (!(await isActiveMemberOfOrg(ctx, principal.orgId, userId))) {
      throw new ApiError({ code: "not_found", status: 404, message: "user is not an active organization member" });
    }
    const now = Date.now();
    const role = body.role ?? "member";
    await upsertTeamMember(ctx, { orgId: principal.orgId, teamId, userId, role, now });
    auditFromRequest(ctx, {
      request,
      principal,
      action: "team.member.add",
      resourceType: "team_member",
      resourceId: userId,
      outcome: "success",
      detail: { team_id: teamId, role },
    });
    return reply.code(201).send({ team_id: teamId, user_id: userId, role, created_at: new Date(now).toISOString() });
  });

  app.delete("/api/v1/teams/:teamId/members/:userId", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const params = parseInput(
      z.object({ teamId: z.string().uuid(), userId: z.string().uuid() }),
      request.params,
      "params",
    );
    await requireTeamAccess(ctx, request, principal, params.teamId, "manage");
    const row = await findTeamMember(ctx, principal.orgId, params.teamId, params.userId);
    if (!row) throw notFound("team member not found");
    if (row.role === "team_admin" && (await countTeamAdmins(ctx, params.teamId)) <= 1) {
      throw conflict("cannot remove the last team_admin");
    }
    await deleteTeamMember(ctx, row.id);
    auditFromRequest(ctx, {
      request,
      principal,
      action: "team.member.remove",
      resourceType: "team_member",
      resourceId: params.userId,
      outcome: "success",
      detail: { team_id: params.teamId },
    });
    return reply.code(204).send();
  });
}
