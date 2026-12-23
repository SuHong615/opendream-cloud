// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import type { Principal } from "../types";
import { ApiError, forbidden, notFound } from "../lib/errors";
import { canonicalRole } from "../lib/permissions";
import { assertAllowedContentType, MAX_CLOUD_FILE_BYTES, normalizeCloudPath } from "../lib/filespace";
import {
  createFileSpace,
  findCloudFile,
  findFileSpace,
  findFileSpaceByName,
  listCloudFiles,
  listFileSpaces,
  softDeleteCloudFile,
  softDeleteFileSpace,
  upsertCloudFile,
  type CloudFileRow,
  type FileSpaceRow,
} from "../repositories/filespaces";
import { isTeamAdmin, isTeamMember, listAdminTeamIds, listTeamIdsForUser } from "../repositories/teams";
import { auditFromRequest } from "../services/audit";
import { requirePermission } from "../services/authz";
import { fileStorageFor, StorageObjectNotFoundError, StorageUnavailableError } from "../services/file-storage";
import { currentRequestId, parseInput, requireCsrf, requireSession } from "./shared";

const uuid = z.string().uuid();
const filespaceParams = z.object({ filespaceId: uuid });
const fileParams = z.object({ filespaceId: uuid, fileId: uuid });

function toIso(value: number | null | undefined): string | null {
  return value === null || value === undefined ? null : new Date(value).toISOString();
}

function serializeFileSpace(row: FileSpaceRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    team_id: row.team_id,
    owner_user_id: row.owner_user_id,
    name: row.name,
    description: row.description,
    retention_days: row.retention_days,
    deleted_at: toIso(row.deleted_at),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

function serializeCloudFile(row: CloudFileRow) {
  return {
    id: row.id,
    filespace_id: row.filespace_id,
    path: row.path,
    name: row.name,
    is_dir: Boolean(row.is_dir),
    content_type: row.content_type,
    size: Number(row.size),
    sha256: row.sha256,
    created_by: row.created_by,
    deleted_at: toIso(row.deleted_at),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

function denyFileSpaceScope(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  space: FileSpaceRow,
  reason: string,
): never {
  auditFromRequest(ctx, {
    request,
    principal,
    action: "authz.denied",
    resourceType: "filespace",
    resourceId: space.id,
    outcome: "denied",
    detail: { role: principal.role, reason, team_id: space.team_id },
  });
  throw forbidden("filespace scope required", { reason: "authz_forbidden", detail_reason: reason });
}

async function requireFileSpaceScope(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  space: FileSpaceRow,
  mode: "read" | "write",
): Promise<void> {
  const role = canonicalRole(principal.role);
  if (role === "org_admin") return;
  if (mode === "read" && role === "auditor") return;
  if (role === "team_admin") {
    if (await isTeamAdmin(ctx, principal.orgId, space.team_id, principal.userId)) return;
    denyFileSpaceScope(ctx, request, principal, space, "team_scope");
  }
  if (await isTeamMember(ctx, principal.orgId, space.team_id, principal.userId)) return;
  denyFileSpaceScope(ctx, request, principal, space, "team_membership_required");
}

function decodeContent(value: string, encoding: "base64" | "utf8"): Uint8Array {
  if (encoding === "base64") {
    if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(value)) {
      throw new ApiError({ code: "validation_failed", message: "content is not valid base64" });
    }
    return new Uint8Array(Buffer.from(value, "base64"));
  }
  return new Uint8Array(Buffer.from(value, "utf8"));
}

function requireStorage(ctx: AppContext) {
  const storage = fileStorageFor(ctx);
  if (!storage) {
    throw new ApiError({
      code: "storage_unavailable",
      message: "object storage is not configured",
      reason: "storage_unavailable",
    });
  }
  return storage;
}

export function registerFileSpaceRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.post("/api/v1/filespaces", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    await requirePermission(ctx, request, principal, "filespace.create", { type: "filespace" });
    const body = parseInput(
      z.object({
        team_id: uuid,
        name: z.string().trim().min(1).max(120),
        description: z.string().max(500).nullish(),
        retention_days: z.number().int().min(1).max(3650).default(30),
      }),
      request.body ?? {},
    );
    const team = await isTeamMember(ctx, principal.orgId, body.team_id, principal.userId);
    const isOrgAdmin = canonicalRole(principal.role) === "org_admin";
    if (!isOrgAdmin && !team) {
      await requirePermission(ctx, request, principal, "filespace.create", { type: "team", id: body.team_id });
      auditFromRequest(ctx, {
        request,
        principal,
        action: "authz.denied",
        resourceType: "filespace",
        resourceId: null,
        outcome: "denied",
        detail: { reason: "team_membership_required", team_id: body.team_id },
      });
      throw forbidden("team membership required", { reason: "authz_forbidden", detail_reason: "team_membership_required" });
    }
    const existing = await findFileSpaceByName(ctx, principal.orgId, body.name);
    if (existing) throw new ApiError({ code: "conflict", message: "filespace name already exists" });
    const space = await createFileSpace(ctx, {
      orgId: principal.orgId,
      teamId: body.team_id,
      ownerUserId: principal.userId,
      name: body.name,
      description: body.description ?? null,
      retentionDays: body.retention_days ?? 30,
      now: Date.now(),
    });
    auditFromRequest(ctx, {
      request,
      principal,
      action: "filespace.create",
      resourceType: "filespace",
      resourceId: space.id,
      outcome: "success",
      detail: { name: space.name, team_id: space.team_id },
    });
    return reply.code(201).send(serializeFileSpace(space));
  });

  app.get("/api/v1/filespaces", async (request) => {
    const principal = await requireSession(ctx, request);
    await requirePermission(ctx, request, principal, "filespace.read", { type: "filespace" });
    const query = parseInput(
      z.object({
        team_id: uuid.optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        offset: z.coerce.number().int().min(0).max(10_000).default(0),
      }),
      request.query ?? {},
      "query",
    );
    const role = canonicalRole(principal.role);
    const queryTeamId = query.team_id;
    const teamIds =
      role === "org_admin" || role === "auditor"
        ? undefined
        : role === "team_admin"
          ? queryTeamId
            ? (await isTeamAdmin(ctx, principal.orgId, queryTeamId, principal.userId))
              ? [queryTeamId]
              : []
            : await listAdminTeamIds(ctx, principal.orgId, principal.userId)
          : queryTeamId
            ? (await isTeamMember(ctx, principal.orgId, queryTeamId, principal.userId))
              ? [queryTeamId]
              : []
            : await listTeamIdsForUser(ctx, principal.orgId, principal.userId);
    const page = await listFileSpaces(ctx, {
      orgId: principal.orgId,
      teamIds,
      limit: query.limit ?? 20,
      offset: query.offset ?? 0,
    });
    return {
      items: page.rows.map(serializeFileSpace),
      next_offset: page.nextOffset,
      request_id: currentRequestId(request),
    };
  });

  app.get("/api/v1/filespaces/:filespaceId", async (request) => {
    const principal = await requireSession(ctx, request);
    const { filespaceId } = parseInput(filespaceParams, request.params, "params");
    const space = await findFileSpace(ctx, principal.orgId, filespaceId);
    if (!space) throw notFound("filespace not found");
    await requirePermission(ctx, request, principal, "filespace.read", { type: "filespace", id: filespaceId });
    await requireFileSpaceScope(ctx, request, principal, space, "read");
    return serializeFileSpace(space);
  });

  app.delete("/api/v1/filespaces/:filespaceId", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { filespaceId } = parseInput(filespaceParams, request.params, "params");
    const space = await findFileSpace(ctx, principal.orgId, filespaceId);
    if (!space) throw notFound("filespace not found");
    await requirePermission(ctx, request, principal, "filespace.delete", { type: "filespace", id: filespaceId });
    await requireFileSpaceScope(ctx, request, principal, space, "write");
    const result = await softDeleteFileSpace(ctx, {
      orgId: principal.orgId,
      id: filespaceId,
      userId: principal.userId,
      now: Date.now(),
    });
    if (result.changed === 0) throw notFound("filespace not found");
    auditFromRequest(ctx, {
      request,
      principal,
      action: "filespace.delete",
      resourceType: "filespace",
      resourceId: filespaceId,
      outcome: "success",
      detail: { name: space.name },
    });
    return reply.code(204).send();
  });

  app.get("/api/v1/filespaces/:filespaceId/files", async (request) => {
    const principal = await requireSession(ctx, request);
    const { filespaceId } = parseInput(filespaceParams, request.params, "params");
    const space = await findFileSpace(ctx, principal.orgId, filespaceId);
    if (!space) throw notFound("filespace not found");
    await requirePermission(ctx, request, principal, "filespace.read", { type: "filespace", id: filespaceId });
    await requireFileSpaceScope(ctx, request, principal, space, "read");
    const query = parseInput(
      z.object({
        directory: z.string().max(1024).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        offset: z.coerce.number().int().min(0).max(10_000).default(0),
      }),
      request.query ?? {},
      "query",
    );
    const prefix = query.directory ? normalizeCloudPath(query.directory).path : "";
    const page = await listCloudFiles(ctx, {
      orgId: principal.orgId,
      filespaceId,
      prefix,
      limit: query.limit ?? 20,
      offset: query.offset ?? 0,
    });
    return {
      items: page.rows.map(serializeCloudFile),
      next_offset: page.nextOffset,
      request_id: currentRequestId(request),
    };
  });

  app.post("/api/v1/filespaces/:filespaceId/files", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { filespaceId } = parseInput(filespaceParams, request.params, "params");
    const space = await findFileSpace(ctx, principal.orgId, filespaceId);
    if (!space) throw notFound("filespace not found");
    await requirePermission(ctx, request, principal, "filespace.write", { type: "filespace", id: filespaceId });
    await requireFileSpaceScope(ctx, request, principal, space, "write");
    const body = parseInput(
      z.object({
        path: z.string().min(1).max(1024),
        content: z.string(),
        content_type: z.string().max(200).optional(),
        encoding: z.enum(["base64", "utf8"]).default("utf8"),
      }),
      request.body ?? {},
    );
    const { path, name } = normalizeCloudPath(body.path);
    const contentType = assertAllowedContentType(body.content_type);
    const bytes = decodeContent(body.content, body.encoding ?? "utf8");
    if (bytes.byteLength > MAX_CLOUD_FILE_BYTES) {
      throw new ApiError({
        code: "payload_too_large",
        message: `file exceeds the ${MAX_CLOUD_FILE_BYTES} byte upload limit`,
      });
    }
    const storage = requireStorage(ctx);
    const key = `${principal.orgId}/${filespaceId}/${path}`;
    let stored: Awaited<ReturnType<typeof storage.put>>;
    try {
      stored = await storage.put(key, bytes, contentType);
    } catch (error) {
      if (error instanceof StorageUnavailableError) {
        throw new ApiError({
          code: "storage_unavailable",
          message: "object storage is unavailable",
          reason: "storage_unavailable",
        });
      }
      throw error;
    }
    const row = await upsertCloudFile(ctx, {
      orgId: principal.orgId,
      filespaceId,
      path,
      name,
      isDir: false,
      contentType,
      size: stored.size,
      sha256: stored.sha256,
      storageKey: key,
      userId: principal.userId,
      now: Date.now(),
    });
    auditFromRequest(ctx, {
      request,
      principal,
      action: "cloudfile.upload",
      resourceType: "cloud_file",
      resourceId: row.id,
      outcome: "success",
      detail: { filespace_id: filespaceId, path, size: stored.size, sha256: stored.sha256 },
    });
    return reply.code(201).send(serializeCloudFile(row));
  });

  app.get("/api/v1/filespaces/:filespaceId/files/:fileId", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    const { filespaceId, fileId } = parseInput(fileParams, request.params, "params");
    const space = await findFileSpace(ctx, principal.orgId, filespaceId);
    if (!space) throw notFound("filespace not found");
    await requirePermission(ctx, request, principal, "filespace.read", { type: "filespace", id: filespaceId });
    await requireFileSpaceScope(ctx, request, principal, space, "read");
    const row = await findCloudFile(ctx, principal.orgId, filespaceId, fileId);
    if (!row || row.is_dir) throw notFound("file not found");
    if (!row.storage_key) throw new ApiError({ code: "not_found", message: "file content is unavailable" });
    const storage = requireStorage(ctx);
    let object: Awaited<ReturnType<typeof storage.get>>;
    try {
      object = await storage.get(row.storage_key);
    } catch (error) {
      if (error instanceof StorageObjectNotFoundError) {
        throw new ApiError({ code: "not_found", message: "file content is unavailable" });
      }
      if (error instanceof StorageUnavailableError) {
        throw new ApiError({
          code: "storage_unavailable",
          message: "object storage is unavailable",
          reason: "storage_unavailable",
        });
      }
      throw error;
    }
    auditFromRequest(ctx, {
      request,
      principal,
      action: "cloudfile.download",
      resourceType: "cloud_file",
      resourceId: row.id,
      outcome: "success",
      detail: { filespace_id: filespaceId, path: row.path, size: Number(row.size) },
    });
    reply.header("content-type", object.contentType ?? row.content_type ?? "application/octet-stream");
    reply.header("content-disposition", `attachment; filename="${row.name.replace(/"/g, "")}"`);
    reply.header("x-content-type-options", "nosniff");
    if (row.sha256) reply.header("x-content-sha256", row.sha256);
    return reply.send(Buffer.from(object.body));
  });

  app.delete("/api/v1/filespaces/:filespaceId/files/:fileId", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const { filespaceId, fileId } = parseInput(fileParams, request.params, "params");
    const space = await findFileSpace(ctx, principal.orgId, filespaceId);
    if (!space) throw notFound("filespace not found");
    await requirePermission(ctx, request, principal, "filespace.delete", { type: "filespace", id: filespaceId });
    await requireFileSpaceScope(ctx, request, principal, space, "write");
    const row = await findCloudFile(ctx, principal.orgId, filespaceId, fileId);
    if (!row) throw notFound("file not found");
    const result = await softDeleteCloudFile(ctx, {
      orgId: principal.orgId,
      filespaceId,
      id: fileId,
      userId: principal.userId,
      now: Date.now(),
    });
    if (result.changed === 0) throw notFound("file not found");
    auditFromRequest(ctx, {
      request,
      principal,
      action: "cloudfile.delete",
      resourceType: "cloud_file",
      resourceId: fileId,
      outcome: "success",
      detail: { filespace_id: filespaceId, path: row.path },
    });
    return reply.code(204).send();
  });
}

export const FILESPACE_ROUTES = [
  { method: "POST", path: "/api/v1/filespaces" },
  { method: "GET", path: "/api/v1/filespaces" },
  { method: "GET", path: "/api/v1/filespaces/:filespaceId" },
  { method: "DELETE", path: "/api/v1/filespaces/:filespaceId" },
  { method: "GET", path: "/api/v1/filespaces/:filespaceId/files" },
  { method: "POST", path: "/api/v1/filespaces/:filespaceId/files" },
  { method: "GET", path: "/api/v1/filespaces/:filespaceId/files/:fileId" },
  { method: "DELETE", path: "/api/v1/filespaces/:filespaceId/files/:fileId" },
] as const;
