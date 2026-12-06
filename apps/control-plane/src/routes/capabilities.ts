// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import type { Principal } from "../types";
import { ApiError, forbidden, notFound, unauthorized } from "../lib/errors";
import { safeEqual } from "../lib/crypto";
import { canonicalRole } from "../lib/permissions";
import { auditFromRequest } from "../services/audit";
import { requirePermission } from "../services/authz";
import {
  assertCapabilityMutationScope,
  assertCapabilityTeamMoveScope,
  assertCapabilityTeamScope,
  assertGrantRevokeScope,
  createCapabilityDraft,
  createDraftVersion,
  createGrant,
  deprecateCapability,
  normalizeActions,
  offlineCapability,
  publishVersion,
  requireCapabilityAccess,
  revokeGrant,
  rollbackVersion,
  serializeCapabilityWithVersions,
} from "../services/capabilities";
import {
  getCapability,
  getCapabilityGrant,
  getCapabilityVersion,
  listCapabilityGrants,
  listCapabilityChangeEvents,
  listCapabilityVersions,
  parseJsonValue,
  queryCapabilities,
  serializeCapability,
  serializeCapabilityGrant,
  updateCapability,
} from "../repositories/capabilities";
import { findTeam, isActiveMemberOfOrg, isTeamAdmin, listTeamIdsForUser } from "../repositories/teams";
import { currentRequestId, parseInput, requireCsrf, requireSession } from "./shared";

const capabilityIdSchema = z.object({ capabilityId: z.string().uuid() });
const capabilityVersionSchema = z.object({ capabilityId: z.string().uuid(), version: z.coerce.number().int().min(1) });

const listQuerySchema = z.object({
  type: z.string().min(1).max(64).optional(),
  status: z.enum(["active", "deprecated", "offline"]).optional(),
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().optional(),
});

const createCapabilitySchema = z.object({
  key: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,120}$/u),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).nullish(),
  category: z.string().min(1).max(64).optional(),
  type: z.string().min(1).max(64).optional(),
  team_id: z.string().uuid().nullish(),
  visibility: z.enum(["private", "team", "org"]).optional(),
  content: z.unknown().optional(),
  content_hash: z.string().min(16).max(128).optional(),
});

const patchCapabilitySchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).nullish(),
  category: z.string().min(1).max(64).optional(),
  team_id: z.string().uuid().nullish(),
  visibility: z.enum(["private", "team", "org"]).optional(),
  enabled: z.boolean().optional(),
});

const createVersionSchema = z.object({
  content: z.record(z.unknown()),
  content_hash: z.string().min(16).max(128),
});

const createGrantSchema = z.object({
  capability_id: z.string().uuid(),
  subject_type: z.enum(["team", "user"]),
  subject_id: z.string().uuid(),
  actions: z.array(z.enum(["view", "use", "run", "publish", "manage"])).min(1).max(5),
  reason: z.string().max(500).nullish(),
  expires_at: z.string().datetime().nullish(),
});

/** P1 internal service-token gate. When unset the internal capability surface is closed. */
function requireServiceToken(ctx: AppContext, request: FastifyRequest): void {
  if (!ctx.env.INTERNAL_SERVICE_TOKEN) throw notFound("route not found");
  const header = request.headers.authorization;
  const token = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token || !safeEqual(token, ctx.env.INTERNAL_SERVICE_TOKEN)) {
    throw unauthorized("service token required");
  }
}

export function registerCapabilityRoutes(app: FastifyInstance, ctx: AppContext): void {
  // ---------------- catalogue
  app.get("/api/v1/capabilities", async (request) => {
    const principal = await requireSession(ctx, request);
    await requirePermission(ctx, request, principal, "capability.read", { type: "capability" });
    const query = parseInput(listQuerySchema, request.query ?? {}, "query");
    const page = await queryCapabilities(ctx.dbPort, principal.orgId, {
      type: query.type,
      status: query.status,
      q: query.q,
      userId: principal.userId,
      role: canonicalRole(principal.role),
      limit: query.limit,
      cursor: query.cursor,
    });
    return {
      items: page.rows.map((row) => serializeCapability(row)),
      next_cursor: page.nextCursor,
      request_id: currentRequestId(request),
    };
  });

  app.post("/api/v1/capabilities", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "capability.create", { type: "capability" });
    const body = parseInput(createCapabilitySchema, request.body ?? {});
    const created = await createCapabilityDraft(ctx, request, principal, {
      key: body.key,
      name: body.name,
      description: body.description ?? null,
      category: body.category ?? body.type,
      team_id: body.team_id ?? null,
      visibility: body.visibility,
      content: body.content,
      content_hash: body.content_hash,
    });
    return reply.code(201).send({
      ...serializeCapabilityWithVersions(created.capability, created.versions),
      request_id: currentRequestId(request),
    });
  });

  app.get("/api/v1/capabilities/:capabilityId", async (request) => {
    const principal = await requireSession(ctx, request);
    await requirePermission(ctx, request, principal, "capability.read", { type: "capability" });
    const { capabilityId } = parseInput(capabilityIdSchema, request.params, "params");
    const capability = await getCapability(ctx, principal.orgId, capabilityId);
    if (!capability) throw notFound("capability not found");
    await requireCapabilityAccess(ctx, request, principal, capability, "view");
    const versions = await listCapabilityVersions(ctx.dbPort, principal.orgId, capability.id);
    return { ...serializeCapabilityWithVersions(capability, versions), request_id: currentRequestId(request) };
  });

  app.patch("/api/v1/capabilities/:capabilityId", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "capability.manage", { type: "capability" });
    const { capabilityId } = parseInput(capabilityIdSchema, request.params, "params");
    const capability = await getCapability(ctx, principal.orgId, capabilityId);
    if (!capability) throw notFound("capability not found");
    await assertCapabilityMutationScope(ctx, request, principal, capability, "edit");
    const body = parseInput(patchCapabilitySchema, request.body ?? {});
    await assertCapabilityTeamMoveScope(ctx, request, principal, capability, body.team_id);
    const effectiveTeamId = body.team_id === undefined ? capability.team_id : body.team_id;
    const effectiveVisibility = body.visibility ?? capability.visibility ?? "private";
    if (effectiveVisibility === "team" && !effectiveTeamId) {
      throw new ApiError({ code: "validation_failed", message: "team_id is required for team visibility" });
    }
    const updated = await updateCapability(ctx, principal.orgId, capability.id, {
      name: body.name,
      description: body.description === undefined ? undefined : body.description,
      category: body.category,
      teamId: body.team_id === undefined ? undefined : body.team_id,
      visibility: body.visibility,
      enabled: body.enabled,
    });
    if (!updated) throw notFound("capability not found");
    auditFromRequest(ctx, {
      request,
      principal,
      action: "capability.update",
      resourceType: "capability",
      resourceId: capability.id,
      outcome: "success",
      detail: { fields: Object.keys(body) },
    });
    const versions = await listCapabilityVersions(ctx.dbPort, principal.orgId, capability.id);
    return { ...serializeCapabilityWithVersions(updated, versions), request_id: currentRequestId(request) };
  });

  app.post("/api/v1/capabilities/:capabilityId/versions", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "capability.create", { type: "capability" });
    const { capabilityId } = parseInput(capabilityIdSchema, request.params, "params");
    const capability = await getCapability(ctx, principal.orgId, capabilityId);
    if (!capability) throw notFound("capability not found");
    await requireCapabilityAccess(ctx, request, principal, capability, "view");
    const body = parseInput(createVersionSchema, request.body ?? {});
    const version = await createDraftVersion(ctx, request, principal, capability, {
      content: body.content,
      content_hash: body.content_hash,
    });
    return reply.code(201).send({
      id: version.id,
      capability_id: version.capability_id,
      version: version.version,
      content: parseJsonValue<Record<string, unknown>>(version.content, {}),
      content_hash: version.content_hash,
      status: version.status,
      created_by: version.created_by,
      created_at: new Date(version.created_at).toISOString(),
      published_at: null,
      request_id: currentRequestId(request),
    });
  });

  app.post("/api/v1/capabilities/:capabilityId/versions/:version/publish", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "capability.publish", { type: "capability" });
    const params = parseInput(capabilityVersionSchema, request.params, "params");
    const capability = await getCapability(ctx, principal.orgId, params.capabilityId);
    if (!capability) throw notFound("capability not found");
    const result = await publishVersion(ctx, request, principal, capability, params.version);
    return {
      capability_id: params.capabilityId,
      version: result.version.version,
      content_hash: result.version.content_hash,
      status: result.version.status,
      idempotent: result.idempotent,
      request_id: currentRequestId(request),
    };
  });

  app.post("/api/v1/capabilities/:capabilityId/versions/:version/rollback", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "capability.publish", { type: "capability" });
    const params = parseInput(capabilityVersionSchema, request.params, "params");
    const capability = await getCapability(ctx, principal.orgId, params.capabilityId);
    if (!capability) throw notFound("capability not found");
    const created = await rollbackVersion(ctx, request, principal, capability, params.version);
    return {
      capability_id: params.capabilityId,
      version: created.version,
      content_hash: created.content_hash,
      status: created.status,
      request_id: currentRequestId(request),
    };
  });

  app.post("/api/v1/capabilities/:capabilityId/deprecate", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "capability.manage", { type: "capability" });
    const { capabilityId } = parseInput(capabilityIdSchema, request.params, "params");
    const capability = await getCapability(ctx, principal.orgId, capabilityId);
    if (!capability) throw notFound("capability not found");
    const updated = await deprecateCapability(ctx, request, principal, capability);
    return { ...serializeCapability(updated), request_id: currentRequestId(request) };
  });

  app.post("/api/v1/capabilities/:capabilityId/offline", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "capability.manage", { type: "capability" });
    const { capabilityId } = parseInput(capabilityIdSchema, request.params, "params");
    const capability = await getCapability(ctx, principal.orgId, capabilityId);
    if (!capability) throw notFound("capability not found");
    const updated = await offlineCapability(ctx, request, principal, capability);
    return { ...serializeCapability(updated), request_id: currentRequestId(request) };
  });

  // ---------------- grants
  app.get("/api/v1/capability-grants", async (request) => {
    const principal = await requireSession(ctx, request);
    await requirePermission(ctx, request, principal, "capability.read", { type: "capability_grant" });
    const query = parseInput(
      z.object({
        capability_id: z.string().uuid().optional(),
        subject_type: z.enum(["team", "user"]).optional(),
        include_revoked: z.enum(["true", "false"]).optional(),
      }),
      request.query ?? {},
      "query",
    );
    const grants = await listCapabilityGrants(ctx.dbPort, principal.orgId, {
      capabilityId: query.capability_id,
      subjectType: query.subject_type,
      includeRevoked: query.include_revoked === "true",
    });
    const role = canonicalRole(principal.role);
    const visible =
      role === "org_admin" || role === "auditor"
        ? grants
        : await filterGrantsForPrincipal(ctx, principal, grants);
    return {
      items: visible.map((row) => serializeCapabilityGrant(row)),
      next_cursor: null,
      request_id: currentRequestId(request),
    };
  });

  app.post("/api/v1/capability-grants", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const body = parseInput(createGrantSchema, request.body ?? {});
    const capability = await getCapability(ctx, principal.orgId, body.capability_id);
    if (!capability) throw notFound("capability not found");
    const isOrgAdmin = canonicalRole(principal.role) === "org_admin";
    const actions = normalizeActions(body.actions);
    if (isOrgAdmin) {
      await requirePermission(ctx, request, principal, "capability.grant", { type: "capability_grant" });
    } else if (actions.some((action) => action === "publish" || action === "manage")) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "capability.grant.denied",
        resourceType: "capability",
        resourceId: capability.id,
        outcome: "denied",
        detail: { reason: "publish_manage_grants_require_org_admin", actions },
      });
      throw forbidden("publish/manage grants require org_admin", { actions });
    }
    if (body.subject_type === "team") {
      const team = await findTeam(ctx, principal.orgId, body.subject_id);
      if (!team) throw notFound("team not found");
    } else if (!(await isActiveMemberOfOrg(ctx, principal.orgId, body.subject_id))) {
      throw notFound("user not found");
    }
    const grant = await createGrant(ctx, request, principal, capability, {
      capability_id: capability.id,
      subject_type: body.subject_type,
      subject_id: body.subject_id,
      actions,
      reason: body.reason ?? null,
      expires_at: body.expires_at ? Date.parse(body.expires_at) : null,
    });
    return reply.code(201).send({ ...serializeCapabilityGrant(grant), request_id: currentRequestId(request) });
  });
  app.delete("/api/v1/capability-grants/:grantId", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { grantId } = parseInput(z.object({ grantId: z.string().uuid() }), request.params, "params");
    const grant = await getCapabilityGrant(ctx.dbPort, principal.orgId, grantId);
    if (!grant || grant.revoked_at !== null) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "capability.grant.denied",
        resourceType: "capability_grant",
        resourceId: grantId,
        outcome: "denied",
        detail: { reason: "grant_not_found_or_revoked" },
      });
      throw notFound("capability grant not found");
    }
    if (canonicalRole(principal.role) === "org_admin") {
      await requirePermission(ctx, request, principal, "capability.grant", { type: "capability_grant" });
    } else {
      const capability = await getCapability(ctx, principal.orgId, grant.capability_id);
      if (!capability) {
        auditFromRequest(ctx, {
          request,
          principal,
          action: "capability.grant.denied",
          resourceType: "capability_grant",
          resourceId: grant.id,
          outcome: "denied",
          detail: { capability_id: grant.capability_id, reason: "capability_not_found" },
        });
        throw notFound("capability grant not found");
      }
      await assertGrantRevokeScope(ctx, request, principal, grant, capability);
    }
    await revokeGrant(ctx, request, principal, grant);
    return reply.code(204).send();
  });
  // ---------------- P1 internal pull surface (service token, tenant-filtered)
  app.get("/internal/capabilities/changes", async (request) => {
    requireServiceToken(ctx, request);
    const query = parseInput(
      z.object({ org: z.string().uuid(), since: z.coerce.number().int().min(0).optional(), limit: z.coerce.number().int().min(1).max(500).optional() }),
      request.query ?? {},
      "query",
    );
    const since = query.since ?? 0;
    const limit = query.limit ?? 200;
    const rows = await listCapabilityChangeEvents(ctx.dbPort, query.org, since, limit);
    const items = rows.map((row) => {
      const payload = parseJsonValue<Record<string, unknown>>(row.payload, {});
      return {
        event_seq: row.seq,
        topic: row.topic,
        org_id: query.org,
        capability_id: typeof payload.capability_id === "string" ? payload.capability_id : null,
        version: typeof payload.version === "number" ? payload.version : null,
        content_hash: typeof payload.content_hash === "string" ? payload.content_hash : null,
        status: typeof payload.status === "string" ? payload.status : null,
        occurred_at: new Date(row.created_at).toISOString(),
      };
    });
    const nextSeq = rows.length > 0 ? Math.max(...rows.map((row) => row.seq)) : since;
    return { org_id: query.org, since, next_seq: nextSeq, items, request_id: currentRequestId(request) };
  });

  app.get("/internal/capabilities/:capabilityId/versions/:version", async (request) => {
    requireServiceToken(ctx, request);
    const params = parseInput(capabilityVersionSchema, request.params, "params");
    const { org } = parseInput(z.object({ org: z.string().uuid() }), request.query ?? {}, "query");
    const version = await getCapabilityVersion(ctx.dbPort, org, params.capabilityId, params.version);
    if (!version) throw notFound("capability version not found");
    return {
      org_id: version.org_id,
      capability_id: version.capability_id,
      version: version.version,
      content: parseJsonValue<Record<string, unknown>>(version.content, {}),
      content_hash: version.content_hash,
      status: version.status,
      published_at: version.published_at ? new Date(version.published_at).toISOString() : null,
      request_id: currentRequestId(request),
    };
  });
}

async function filterGrantsForPrincipal(
  ctx: AppContext,
  principal: Principal,
  grants: Awaited<ReturnType<typeof listCapabilityGrants>>,
) {
  const teamIds = await listTeamIdsForUser(ctx, principal.orgId, principal.userId);
  const visibleTeams = new Set<string>();
  for (const teamId of teamIds) {
    if (await isTeamAdmin(ctx, principal.orgId, teamId, principal.userId)) visibleTeams.add(teamId);
  }
  return grants.filter(
    (grant) =>
      (grant.subject_type === "user" && grant.subject_id === principal.userId) ||
      (grant.subject_type === "team" && grant.subject_id !== null && visibleTeams.has(grant.subject_id)),
  );
}
