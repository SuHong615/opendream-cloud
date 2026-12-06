// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import { ApiError } from "../lib/errors";
import { canonicalRole, type TenantRole } from "../lib/permissions";
import { auditFromRequest } from "../services/audit";
import {
  ScimError,
  authenticateScimToken,
  createScimGroup,
  deleteScimGroup,
  deleteScimUser,
  findGroup,
  findUserMembership,
  groupsOfUser,
  listGroups,
  listUserMemberships,
  parseScimRole,
  patchScimGroup,
  provisionScimUser,
  updateScimUser,
  type ScimAuth,
  type TeamMemberRow,
  type TeamRow,
  type UserMembershipRow,
} from "../services/scim";

/**
 * SCIM 2.0 provisioning endpoints (P0-M2). Persistence/provisioning lives in services/scim.ts;
 * this module owns HTTP parsing, SCIM serialization and per-call audit.
 */
const SCIM_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const SCIM_GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const SCIM_LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const SCIM_ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";

function scimError(reply: FastifyReply, error: ScimError): FastifyReply {
  return reply.code(error.status).send({
    schemas: [SCIM_ERROR_SCHEMA],
    detail: error.message,
    status: String(error.status),
    ...(error.scimType ? { scimType: error.scimType } : {}),
  });
}

function listQuery(request: FastifyRequest): { startIndex: number; count: number; filter?: string } {
  const query = request.query as { startIndex?: string; count?: string; filter?: string };
  const startIndex = Math.max(1, Number(query.startIndex ?? 1) || 1);
  const count = Math.min(200, Math.max(0, Number(query.count ?? 100) || 100));
  return { startIndex, count, filter: query.filter };
}

function scimUserResource(row: UserMembershipRow, groups: Array<{ value: string; display: string }>) {
  const role = canonicalRole(row.role) ?? row.role;
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: row.user_id,
    externalId: row.membership_id,
    userName: row.email,
    name: { formatted: row.display_name },
    displayName: row.display_name,
    emails: [{ value: row.email, primary: true }],
    active: row.membership_status === "active" && row.user_status === "active",
    roles: [{ value: role, primary: true }],
    groups,
    meta: {
      resourceType: "User",
      created: new Date(row.user_created_at).toISOString(),
      lastModified: new Date(row.membership_created_at).toISOString(),
      location: `/scim/v2/Users/${row.user_id}`,
    },
  };
}

function scimGroupResource(team: TeamRow, members: TeamMemberRow[]) {
  return {
    schemas: [SCIM_GROUP_SCHEMA],
    id: team.id,
    displayName: team.name,
    members: members.map((member) => ({ value: member.user_id, display: member.email })),
    meta: {
      resourceType: "Group",
      created: new Date(team.created_at).toISOString(),
      lastModified: new Date(team.updated_at).toISOString(),
      location: `/scim/v2/Groups/${team.id}`,
    },
  };
}

function matchesUserFilter(row: UserMembershipRow, filter: string | undefined): boolean {
  if (!filter) return true;
  const match = /^\s*userName\s+eq\s+"([^"]+)"\s*$/iu.exec(filter);
  if (!match) return true;
  return row.email.toLowerCase() === match[1]!.toLowerCase();
}

function matchesGroupFilter(team: TeamRow, filter: string | undefined): boolean {
  if (!filter) return true;
  const match = /^\s*displayName\s+eq\s+"([^"]+)"\s*$/iu.exec(filter);
  return match ? team.name.toLowerCase() === match[1]!.toLowerCase() : true;
}

function roleFromBody(body: { roles?: Array<{ value?: unknown }> } | undefined): TenantRole {
  const first = body?.roles?.[0]?.value;
  return parseScimRole(first) ?? "viewer";
}

function normalizeMemberValues(value: unknown): string[] {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === "string" ? item : typeof item === "object" && item !== null ? (item as { value?: unknown }).value : undefined))
      .filter((item): item is string => typeof item === "string");
  }
  if (typeof value === "object" && value !== null) {
    const single = (value as { value?: unknown }).value;
    if (typeof single === "string") return [single];
  }
  return [];
}

const userCreateSchema = z.object({
  userName: z.string().email(),
  displayName: z.string().max(200).optional(),
  active: z.boolean().optional(),
  roles: z.array(z.object({ value: z.string().optional(), primary: z.boolean().optional() })).optional(),
  name: z.object({ formatted: z.string().optional() }).optional(),
});

const patchSchema = z.object({
  schemas: z.array(z.string()).optional(),
  Operations: z
    .array(
      z.object({
        op: z.string(),
        path: z.string().optional(),
        value: z.unknown().optional(),
      }),
    )
    .optional(),
  active: z.boolean().optional(),
});

const groupCreateSchema = z.object({
  displayName: z.string().min(1).max(200),
  members: z.array(z.object({ value: z.string().min(1), display: z.string().optional() })).max(1000).optional(),
});

export function registerScimRoutes(app: FastifyInstance, ctx: AppContext): void {
  const guard =
    (handler: (input: { auth: ScimAuth; request: FastifyRequest; reply: FastifyReply }) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
      let auth: ScimAuth;
      try {
        auth = await authenticateScimToken(ctx, request);
      } catch (error) {
        if (error instanceof ScimError) {
          auditFromRequest(ctx, {
            request,
            actor: { type: "service", id: "scim-token:unauthenticated" },
            action: "scim.auth",
            resourceType: "scim",
            resourceId: null,
            outcome: "denied",
            orgId: null,
            detail: { path: request.url, reason: error.message },
          });
          return scimError(reply, error);
        }
        throw error;
      }
      const auditBase = {
        request,
        actor: { type: "service" as const, id: `scim-token:${auth.tokenId}` },
        orgId: auth.orgId,
      };
      try {
        const result = await handler({ auth, request, reply });
        auditFromRequest(ctx, {
          ...auditBase,
          action: `scim.${request.method.toLowerCase()}`,
          resourceType: "scim",
          resourceId: null,
          outcome: "success",
          detail: { path: request.url, token_id: auth.tokenId },
        });
        return result;
      } catch (error) {
        auditFromRequest(ctx, {
          ...auditBase,
          action: `scim.${request.method.toLowerCase()}`,
          resourceType: "scim",
          resourceId: null,
          outcome: error instanceof ScimError && error.status < 500 ? "denied" : "error",
          detail: { path: request.url, token_id: auth.tokenId, error: error instanceof Error ? error.message : String(error) },
        });
        if (error instanceof ScimError) return scimError(reply, error);
        if (error instanceof ApiError) return scimError(reply, new ScimError(error.status, error.message));
        throw error;
      }
    };

  app.get(
    "/scim/v2/ServiceProviderConfig",
    guard(async () => ({
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
      documentationUri: "/docs/02-architecture/openapi.yaml",
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: 200 },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [
        {
          type: "oauthbearertoken",
          name: "OAuth Bearer Token",
          description: "Tenant-scoped SCIM token",
          specUri: "https://www.rfc-editor.org/info/rfc6750",
          primary: true,
        },
      ],
      meta: { resourceType: "ServiceProviderConfig", location: "/scim/v2/ServiceProviderConfig" },
    })),
  );

  // ---------------- Users
  app.get(
    "/scim/v2/Users",
    guard(async ({ auth, request }) => {
      const { startIndex, count, filter } = listQuery(request);
      const rows = (await listUserMemberships(ctx, auth.orgId)).filter((row) => matchesUserFilter(row, filter));
      const page = rows.slice(startIndex - 1, startIndex - 1 + count);
      const resources = await Promise.all(
        page.map(async (row) => scimUserResource(row, await groupsOfUser(ctx, auth.orgId, row.user_id))),
      );
      return {
        schemas: [SCIM_LIST_SCHEMA],
        totalResults: rows.length,
        startIndex,
        itemsPerPage: resources.length,
        Resources: resources,
      };
    }),
  );

  app.get(
    "/scim/v2/Users/:userId",
    guard(async ({ auth, request }) => {
      const { userId } = z.object({ userId: z.string().min(1) }).parse(request.params);
      const row = await findUserMembership(ctx, auth.orgId, userId);
      if (!row) throw new ScimError(404, "user not found");
      return scimUserResource(row, await groupsOfUser(ctx, auth.orgId, userId));
    }),
  );

  app.post(
    "/scim/v2/Users",
    guard(async ({ auth, request, reply }) => {
      const body = userCreateSchema.parse(request.body ?? {});
      const row = await provisionScimUser(ctx, {
        orgId: auth.orgId,
        userName: body.userName,
        displayName: body.displayName ?? body.name?.formatted,
        role: roleFromBody(body),
        active: body.active !== false,
      });
      return reply.code(201).send(scimUserResource(row, await groupsOfUser(ctx, auth.orgId, row.user_id)));
    }),
  );

  app.patch(
    "/scim/v2/Users/:userId",
    guard(async ({ auth, request }) => {
      const { userId } = z.object({ userId: z.string().min(1) }).parse(request.params);
      const body = patchSchema.parse(request.body ?? {});
      let active = body.active;
      let displayName: string | undefined;
      let role: TenantRole | undefined;
      for (const op of body.Operations ?? []) {
        const path = (op.path ?? "").toLowerCase();
        if (path === "active") {
          if (op.op.toLowerCase() === "remove") active = false;
          else if (typeof op.value === "boolean") active = op.value;
        } else if (path === "name.formatted" || path === "displayname") {
          if (typeof op.value === "string") displayName = op.value;
        } else if (path === "roles" || path === "urn:ietf:params:scim:schemas:core:2.0:user:roles") {
          if (Array.isArray(op.value)) role = parseScimRole((op.value[0] as { value?: unknown } | undefined)?.value);
        } else if (path === "" && op.value && typeof op.value === "object") {
          const value = op.value as { active?: unknown; displayName?: unknown; roles?: Array<{ value?: unknown }> };
          if (typeof value.active === "boolean") active = value.active;
          if (typeof value.displayName === "string") displayName = value.displayName;
          role = parseScimRole(value.roles?.[0]?.value) ?? role;
        }
      }
      const row = await updateScimUser(ctx, { orgId: auth.orgId, userId, active, displayName, role });
      return scimUserResource(row, await groupsOfUser(ctx, auth.orgId, userId));
    }),
  );

  app.delete(
    "/scim/v2/Users/:userId",
    guard(async ({ auth, request, reply }) => {
      const { userId } = z.object({ userId: z.string().min(1) }).parse(request.params);
      await deleteScimUser(ctx, auth.orgId, userId);
      return reply.code(204).send();
    }),
  );

  // ---------------- Groups (org teams)
  app.get(
    "/scim/v2/Groups",
    guard(async ({ auth, request }) => {
      const { startIndex, count, filter } = listQuery(request);
      const { teams, members } = await listGroups(ctx, auth.orgId);
      const filtered = teams.filter((team) => matchesGroupFilter(team, filter));
      const page = filtered.slice(startIndex - 1, startIndex - 1 + count);
      return {
        schemas: [SCIM_LIST_SCHEMA],
        totalResults: filtered.length,
        startIndex,
        itemsPerPage: page.length,
        Resources: page.map((team) => scimGroupResource(team, members.filter((member) => member.team_id === team.id))),
      };
    }),
  );

  app.get(
    "/scim/v2/Groups/:groupId",
    guard(async ({ auth, request }) => {
      const { groupId } = z.object({ groupId: z.string().min(1) }).parse(request.params);
      const group = await findGroup(ctx, auth.orgId, groupId);
      if (!group) throw new ScimError(404, "group not found");
      return scimGroupResource(group.team, group.members);
    }),
  );

  app.post(
    "/scim/v2/Groups",
    guard(async ({ auth, request, reply }) => {
      const body = groupCreateSchema.parse(request.body ?? {});
      const group = await createScimGroup(ctx, {
        orgId: auth.orgId,
        displayName: body.displayName,
        memberIds: (body.members ?? []).map((member) => member.value),
      });
      return reply.code(201).send(scimGroupResource(group.team, group.members));
    }),
  );

  app.patch(
    "/scim/v2/Groups/:groupId",
    guard(async ({ auth, request }) => {
      const { groupId } = z.object({ groupId: z.string().min(1) }).parse(request.params);
      const body = patchSchema.parse(request.body ?? {});
      let displayName: string | undefined;
      const addMemberIds: string[] = [];
      const removeMemberIds: string[] = [];
      for (const op of body.Operations ?? []) {
        const path = (op.path ?? "").toLowerCase();
        const verb = op.op.toLowerCase();
        if (path === "displayname" && typeof op.value === "string") {
          displayName = op.value;
        } else if (path === "members") {
          if (verb === "remove") removeMemberIds.push(...normalizeMemberValues(op.value));
          else addMemberIds.push(...normalizeMemberValues(op.value));
        } else if (path === "" && op.value && typeof op.value === "object") {
          const value = op.value as { displayName?: unknown };
          if (typeof value.displayName === "string") displayName = value.displayName;
        }
      }
      const group = await patchScimGroup(ctx, { orgId: auth.orgId, groupId, displayName, addMemberIds, removeMemberIds });
      return scimGroupResource(group.team, group.members);
    }),
  );

  app.delete(
    "/scim/v2/Groups/:groupId",
    guard(async ({ auth, request, reply }) => {
      const { groupId } = z.object({ groupId: z.string().min(1) }).parse(request.params);
      await deleteScimGroup(ctx, auth.orgId, groupId);
      return reply.code(204).send();
    }),
  );
}
