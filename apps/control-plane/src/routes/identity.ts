// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import type { Principal } from "../types";
import { ApiError, badRequest, conflict } from "../lib/errors";
import { b64url, hashApiKey, randomId } from "../lib/crypto";
import { encryptSecret, secretKeyFor } from "../lib/secret-box";
import { TENANT_ROLES } from "../lib/permissions";
import { auditFromRequest } from "../services/audit";
import { requirePermission } from "../services/authz";
import { revokeOrgSessions } from "../services/sessions";
import {
  createDomain,
  deleteDomain,
  deleteGroupRoleMap,
  deleteIdpConfig,
  findDomain,
  findScimToken,
  getIdpConfigRow,
  insertScimToken,
  listDomains,
  listGroupRoleMap,
  listScimTokens,
  revokeScimToken,
  rotateScimToken,
  teamExistsInOrg,
  upsertGroupRoleMap,
  upsertIdpConfig,
  verifyDomain,
  type DomainRow,
  type GroupRoleMapRow,
  type IdpRow,
  type ScimTokenRow,
} from "../repositories/identity";
import { currentRequestId, parseInput, requireCsrf, requireSession } from "./shared";

const domainPattern = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/u;

function requireOwnOrg(principal: Principal, orgId: string): void {
  if (principal.orgId !== orgId) throw new ApiError({ code: "not_found", status: 404, message: "organization not found" });
}

function serializeDomain(row: DomainRow) {
  return {
    id: row.id,
    domain: row.domain,
    verified: row.verified_at !== null,
    verified_at: row.verified_at ? new Date(row.verified_at).toISOString() : null,
    verification_token: row.verified_at ? null : row.verification_token,
    created_at: new Date(row.created_at).toISOString(),
  };
}

function serializeIdp(row: IdpRow) {
  return {
    org_id: row.org_id,
    issuer: row.issuer,
    client_id: row.client_id,
    scopes: row.scopes,
    group_claim: row.group_claim,
    jit_enabled: Boolean(row.jit_enabled),
    scim_only: Boolean(row.scim_only),
    has_client_secret: row.client_secret_ref !== null,
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

function serializeScimToken(row: ScimTokenRow) {
  return {
    id: row.id,
    label: row.label,
    prefix: row.prefix,
    created_by: row.created_by,
    created_at: new Date(row.created_at).toISOString(),
    expires_at: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    revoked_at: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
  };
}

function serializeGroupRoleMap(row: GroupRoleMapRow) {
  return { id: row.id, idp_group: row.idp_group, team_id: row.team_id, role: row.role };
}

function newScimToken(pepper: string): { plaintext: string; hash: string; prefix: string } {
  const kid = b64url(Buffer.from(crypto.getRandomValues(new Uint8Array(6)))).slice(0, 8).toLowerCase();
  const secret = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const prefix = `ocs_${kid}`;
  const plaintext = `${prefix}_${secret}`;
  return { plaintext, hash: hashApiKey(pepper, plaintext), prefix };
}

async function requireOrgRoute(ctx: AppContext, request: FastifyRequest, permission: string): Promise<Principal> {
  const principal = await requireSession(ctx, request);
  const { orgId } = parseInput(z.object({ orgId: z.string().uuid() }), request.params, "params");
  requireOwnOrg(principal, orgId);
  await requirePermission(ctx, request, principal, permission, { type: "org", id: orgId });
  return principal;
}

export function registerIdentityAdminRoutes(app: FastifyInstance, ctx: AppContext): void {
  // ---------------- email domains (tenant claim for OIDC)
  app.get("/api/v1/orgs/:orgId/domains", async (request) => {
    const principal = await requireOrgRoute(ctx, request, "org.security.read");
    const rows = await listDomains(ctx, principal.orgId);
    return { items: rows.map(serializeDomain), request_id: currentRequestId(request) };
  });

  app.post("/api/v1/orgs/:orgId/domains", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { orgId } = parseInput(z.object({ orgId: z.string().uuid() }), request.params, "params");
    requireOwnOrg(principal, orgId);
    await requirePermission(ctx, request, principal, "domain.manage", { type: "org", id: orgId });
    const body = parseInput(
      z.object({ domain: z.string().min(3).max(253).transform((value) => value.trim().toLowerCase()) }),
      request.body ?? {},
    );
    if (!domainPattern.test(body.domain)) throw badRequest("invalid domain");
    const token = randomId();
    let id: string;
    try {
      id = await createDomain(ctx, orgId, body.domain, token);
    } catch {
      throw conflict("domain is already claimed", "ws_quota_exceeded");
    }
    auditFromRequest(ctx, {
      request,
      principal,
      action: "org.domain.claim",
      resourceType: "org_domain",
      resourceId: id,
      outcome: "success",
      detail: { domain: body.domain },
    });
    return reply.code(201).send({
      id,
      org_id: orgId,
      domain: body.domain,
      verified: false,
      verification_token: token,
      created_at: new Date().toISOString(),
    });
  });

  app.post("/api/v1/orgs/:orgId/domains/:domainId/verify", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const params = parseInput(
      z.object({ orgId: z.string().uuid(), domainId: z.string().uuid() }),
      request.params,
      "params",
    );
    requireOwnOrg(principal, params.orgId);
    await requirePermission(ctx, request, principal, "domain.manage", { type: "org_domain", id: params.domainId });
    const body = parseInput(z.object({ token: z.string().min(1) }), request.body ?? {});
    const row = await findDomain(ctx, principal.orgId, params.domainId);
    if (!row) throw new ApiError({ code: "not_found", status: 404, message: "domain not found" });
    if (row.verification_token !== body.token) throw badRequest("invalid verification token");
    const now = Date.now();
    await verifyDomain(ctx, principal.orgId, row.id, now);
    auditFromRequest(ctx, {
      request,
      principal,
      action: "org.domain.verify",
      resourceType: "org_domain",
      resourceId: row.id,
      outcome: "success",
      detail: { domain: row.domain },
    });
    return { ...serializeDomain({ ...row, verified_at: now, verification_token: null }) };
  });

  app.delete("/api/v1/orgs/:orgId/domains/:domainId", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const params = parseInput(
      z.object({ orgId: z.string().uuid(), domainId: z.string().uuid() }),
      request.params,
      "params",
    );
    requireOwnOrg(principal, params.orgId);
    await requirePermission(ctx, request, principal, "domain.manage", { type: "org_domain", id: params.domainId });
    if (!(await deleteDomain(ctx, principal.orgId, params.domainId))) {
      throw new ApiError({ code: "not_found", status: 404, message: "domain not found" });
    }
    auditFromRequest(ctx, {
      request,
      principal,
      action: "org.domain.remove",
      resourceType: "org_domain",
      resourceId: params.domainId,
      outcome: "success",
    });
    return reply.code(204).send();
  });

  // ---------------- per-tenant IdP configuration
  app.get("/api/v1/orgs/:orgId/idp", async (request) => {
    const principal = await requireOrgRoute(ctx, request, "org.security.read");
    const row = await getIdpConfigRow(ctx, principal.orgId);
    return { idp: row ? serializeIdp(row) : null, request_id: currentRequestId(request) };
  });

  app.put("/api/v1/orgs/:orgId/idp", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { orgId } = parseInput(z.object({ orgId: z.string().uuid() }), request.params, "params");
    requireOwnOrg(principal, orgId);
    await requirePermission(ctx, request, principal, "idp.manage", { type: "org", id: orgId });
    const body = parseInput(
      z.object({
        issuer: z.string().url(),
        client_id: z.string().min(1).max(255),
        client_secret: z.string().max(4096).optional(),
        scopes: z.string().max(500).optional(),
        group_claim: z.string().min(1).max(64).optional(),
        jit_enabled: z.boolean().optional(),
        scim_only: z.boolean().optional(),
      }),
      request.body ?? {},
    );
    const existing = await getIdpConfigRow(ctx, orgId);
    const secretRef =
      body.client_secret === undefined
        ? (existing?.client_secret_ref ?? null)
        : body.client_secret === ""
          ? null
          : encryptSecret(secretKeyFor(ctx.env), body.client_secret);
    await upsertIdpConfig(
      ctx,
      orgId,
      {
        issuer: body.issuer,
        clientId: body.client_id,
        clientSecretRef: secretRef,
        scopes: body.scopes ?? existing?.scopes ?? "openid profile email",
        groupClaim: body.group_claim ?? existing?.group_claim ?? "groups",
        jitEnabled: body.jit_enabled === undefined ? (existing ? Boolean(existing.jit_enabled) : true) : body.jit_enabled,
        scimOnly: body.scim_only === undefined ? (existing ? Boolean(existing.scim_only) : false) : body.scim_only,
      },
      existing?.created_at ?? Date.now(),
    );
    // IdP / JIT policy change invalidates every existing browser session in this tenant.
    const revoked = await revokeOrgSessions(ctx.dbPort, orgId);
    auditFromRequest(ctx, {
      request,
      principal,
      action: "org.idp.update",
      resourceType: "org_idp_config",
      resourceId: orgId,
      outcome: "success",
      detail: { issuer: body.issuer, jit_enabled: body.jit_enabled, scim_only: body.scim_only, sessions_revoked: revoked },
    });
    const row = await getIdpConfigRow(ctx, orgId);
    return { idp: row ? serializeIdp(row) : null };
  });

  app.delete("/api/v1/orgs/:orgId/idp", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { orgId } = parseInput(z.object({ orgId: z.string().uuid() }), request.params, "params");
    requireOwnOrg(principal, orgId);
    await requirePermission(ctx, request, principal, "idp.manage", { type: "org", id: orgId });
    await deleteIdpConfig(ctx, orgId);
    const revoked = await revokeOrgSessions(ctx.dbPort, orgId);
    auditFromRequest(ctx, {
      request,
      principal,
      action: "org.idp.delete",
      resourceType: "org_idp_config",
      resourceId: orgId,
      outcome: "success",
      detail: { sessions_revoked: revoked },
    });
    return reply.code(204).send();
  });

  // ---------------- SCIM bearer tokens (hash only, rotate/revoke)
  app.get("/api/v1/orgs/:orgId/scim-tokens", async (request) => {
    const principal = await requireOrgRoute(ctx, request, "scim.manage");
    const rows = await listScimTokens(ctx, principal.orgId);
    return { items: rows.map(serializeScimToken), request_id: currentRequestId(request) };
  });

  app.post("/api/v1/orgs/:orgId/scim-tokens", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { orgId } = parseInput(z.object({ orgId: z.string().uuid() }), request.params, "params");
    requireOwnOrg(principal, orgId);
    await requirePermission(ctx, request, principal, "scim.manage", { type: "org", id: orgId });
    const body = parseInput(
      z.object({ label: z.string().max(120).optional(), expires_at: z.string().datetime({ offset: true }).optional() }),
      request.body ?? {},
    );
    const created = newScimToken(ctx.env.APIKEY_PEPPER);
    const inserted = await insertScimToken(ctx, {
      orgId,
      tokenHash: created.hash,
      prefix: created.prefix,
      label: body.label ?? null,
      createdBy: principal.userId,
      expiresAt: body.expires_at ? Date.parse(body.expires_at) : null,
    });
    auditFromRequest(ctx, {
      request,
      principal,
      action: "scim.token.create",
      resourceType: "scim_token",
      resourceId: inserted.id,
      outcome: "success",
      detail: { label: body.label ?? null },
    });
    return reply.code(201).send({
      ...serializeScimToken({
        id: inserted.id,
        org_id: orgId,
        label: body.label ?? null,
        prefix: created.prefix,
        created_by: principal.userId,
        created_at: inserted.createdAt,
        expires_at: body.expires_at ? Date.parse(body.expires_at) : null,
        revoked_at: null,
      }),
      plaintext: created.plaintext,
      warning: "请立即保存，此后无法再次获取明文",
    });
  });

  app.post("/api/v1/orgs/:orgId/scim-tokens/:tokenId/rotate", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const params = parseInput(
      z.object({ orgId: z.string().uuid(), tokenId: z.string().uuid() }),
      request.params,
      "params",
    );
    requireOwnOrg(principal, params.orgId);
    await requirePermission(ctx, request, principal, "scim.manage", { type: "scim_token", id: params.tokenId });
    const existing = await findScimToken(ctx, params.orgId, params.tokenId);
    if (!existing) throw new ApiError({ code: "not_found", status: 404, message: "SCIM token not found" });
    const created = newScimToken(ctx.env.APIKEY_PEPPER);
    const inserted = await rotateScimToken(ctx, {
      orgId: params.orgId,
      previousId: existing.id,
      tokenHash: created.hash,
      prefix: created.prefix,
      label: existing.label,
      createdBy: principal.userId,
      expiresAt: existing.expires_at,
    });
    auditFromRequest(ctx, {
      request,
      principal,
      action: "scim.token.rotate",
      resourceType: "scim_token",
      resourceId: inserted.id,
      outcome: "success",
      detail: { rotated_from: existing.id },
    });
    return reply.code(201).send({
      ...serializeScimToken({
        id: inserted.id,
        org_id: params.orgId,
        label: existing.label,
        prefix: created.prefix,
        created_by: principal.userId,
        created_at: inserted.createdAt,
        expires_at: existing.expires_at,
        revoked_at: null,
      }),
      plaintext: created.plaintext,
      warning: "请立即保存，此后无法再次获取明文",
    });
  });

  app.delete("/api/v1/orgs/:orgId/scim-tokens/:tokenId", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const params = parseInput(
      z.object({ orgId: z.string().uuid(), tokenId: z.string().uuid() }),
      request.params,
      "params",
    );
    requireOwnOrg(principal, params.orgId);
    await requirePermission(ctx, request, principal, "scim.manage", { type: "scim_token", id: params.tokenId });
    if (!(await revokeScimToken(ctx, params.orgId, params.tokenId))) {
      throw new ApiError({ code: "not_found", status: 404, message: "SCIM token not found" });
    }
    auditFromRequest(ctx, {
      request,
      principal,
      action: "scim.token.revoke",
      resourceType: "scim_token",
      resourceId: params.tokenId,
      outcome: "success",
    });
    return reply.code(204).send();
  });

  // ---------------- IdP group -> tenant role / team mapping (SCIM authoritative)
  app.get("/api/v1/orgs/:orgId/group-role-map", async (request) => {
    const principal = await requireOrgRoute(ctx, request, "org.security.read");
    const rows = await listGroupRoleMap(ctx, principal.orgId);
    return { items: rows.map(serializeGroupRoleMap), request_id: currentRequestId(request) };
  });

  app.put("/api/v1/orgs/:orgId/group-role-map/:idpGroup", async (request) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const params = parseInput(
      z.object({ orgId: z.string().uuid(), idpGroup: z.string().min(1).max(160) }),
      request.params,
      "params",
    );
    requireOwnOrg(principal, params.orgId);
    await requirePermission(ctx, request, principal, "idp.manage", { type: "group_role_map", id: params.idpGroup });
    const body = parseInput(
      z.object({
        role: z.enum(TENANT_ROLES),
        team_id: z.string().uuid().nullish(),
      }),
      request.body ?? {},
    );
    if (body.team_id && !(await teamExistsInOrg(ctx, params.orgId, body.team_id))) {
      throw badRequest("team_id not found in organization");
    }
    const row = await upsertGroupRoleMap(ctx, {
      orgId: params.orgId,
      idpGroup: params.idpGroup,
      role: body.role,
      teamId: body.team_id ?? null,
    });
    auditFromRequest(ctx, {
      request,
      principal,
      action: "org.group_role_map.update",
      resourceType: "group_role_map",
      resourceId: params.idpGroup,
      outcome: "success",
      detail: { role: body.role, team_id: body.team_id ?? null },
    });
    return serializeGroupRoleMap(row);
  });

  app.delete("/api/v1/orgs/:orgId/group-role-map/:idpGroup", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const params = parseInput(
      z.object({ orgId: z.string().uuid(), idpGroup: z.string().min(1).max(160) }),
      request.params,
      "params",
    );
    requireOwnOrg(principal, params.orgId);
    await requirePermission(ctx, request, principal, "idp.manage", { type: "group_role_map", id: params.idpGroup });
    if (!(await deleteGroupRoleMap(ctx, params.orgId, params.idpGroup))) {
      throw new ApiError({ code: "not_found", status: 404, message: "group mapping not found" });
    }
    auditFromRequest(ctx, {
      request,
      principal,
      action: "org.group_role_map.remove",
      resourceType: "group_role_map",
      resourceId: params.idpGroup,
      outcome: "success",
    });
    return reply.code(204).send();
  });
}
