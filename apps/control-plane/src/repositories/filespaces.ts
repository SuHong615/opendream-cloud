// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import { ApiError } from "../lib/errors";
import { randomId } from "../lib/crypto";

/**
 * P1 FileSpace persistence.
 *
 * A FileSpace belongs to exactly one org and one team. Cross-tenant ids never resolve (the route
 * turns `undefined` into 404). Team is not a security boundary; write scope is enforced by the
 * route using `isTeamMember`/`isTeamAdmin` before calling into the repository.
 */
export interface FileSpaceRow {
  id: string;
  org_id: string;
  team_id: string;
  owner_user_id: string;
  name: string;
  description: string | null;
  retention_days: number;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface CloudFileRow {
  id: string;
  org_id: string;
  filespace_id: string;
  path: string;
  name: string;
  is_dir: number | boolean;
  content_type: string | null;
  size: number | string;
  sha256: string | null;
  storage_key: string | null;
  created_by: string;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface CreateFileSpaceInput {
  orgId: string;
  teamId: string;
  ownerUserId: string;
  name: string;
  description: string | null;
  retentionDays: number;
  now: number;
}

export async function createFileSpace(ctx: AppContext, input: CreateFileSpaceInput): Promise<FileSpaceRow> {
  const id = randomId();
  const row = await ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      await tx.run(
        `INSERT INTO filespaces
           (id, org_id, team_id, owner_user_id, name, description, retention_days, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        [id, input.orgId, input.teamId, input.ownerUserId, input.name, input.description, input.retentionDays, input.now, input.now],
      );
      const created = await tx.get<FileSpaceRow>("SELECT * FROM filespaces WHERE org_id = ? AND id = ?", [
        input.orgId,
        id,
      ]);
      if (!created) throw new ApiError({ code: "internal_error", message: "filespace insert did not persist" });
      return created;
    },
    { userId: input.ownerUserId },
  );
  return row;
}

export async function findFileSpace(ctx: AppContext, orgId: string, id: string): Promise<FileSpaceRow | undefined> {
  return (
    (await ctx.dbPort.get<FileSpaceRow>(
      "SELECT * FROM filespaces WHERE org_id = ? AND id = ? AND deleted_at IS NULL",
      [orgId, id],
    )) ?? undefined
  );
}

export async function findFileSpaceByName(ctx: AppContext, orgId: string, name: string): Promise<FileSpaceRow | undefined> {
  return (
    (await ctx.dbPort.get<FileSpaceRow>(
      "SELECT * FROM filespaces WHERE org_id = ? AND name = ? AND deleted_at IS NULL",
      [orgId, name],
    )) ?? undefined
  );
}

export async function listFileSpaces(
  ctx: AppContext,
  input: { orgId: string; teamIds?: string[]; limit: number; offset: number },
): Promise<{ rows: FileSpaceRow[]; nextOffset: number | null }> {
  const where = ["org_id = ?", "deleted_at IS NULL"];
  const params: unknown[] = [input.orgId];
  if (input.teamIds !== undefined) {
    if (input.teamIds.length === 0) return { rows: [], nextOffset: null };
    where.push(`team_id IN (${input.teamIds.map(() => "?").join(", ")})`);
    params.push(...input.teamIds);
  }
  params.push(input.limit + 1, input.offset);
  const rows = await ctx.dbPort.all<FileSpaceRow>(
    `SELECT * FROM filespaces WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    params,
  );
  const hasMore = rows.length > input.limit;
  return { rows: hasMore ? rows.slice(0, input.limit) : rows, nextOffset: hasMore ? input.offset + input.limit : null };
}

export async function softDeleteFileSpace(
  ctx: AppContext,
  input: { orgId: string; id: string; userId: string; now: number },
): Promise<{ changed: number }> {
  return ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      const space = await tx.get<{ id: string }>("SELECT id FROM filespaces WHERE org_id = ? AND id = ? AND deleted_at IS NULL", [
        input.orgId,
        input.id,
      ]);
      if (!space) return { changed: 0 };
      await tx.run("UPDATE filespaces SET deleted_at = ?, updated_at = ? WHERE org_id = ? AND id = ?", [
        input.now,
        input.now,
        input.orgId,
        input.id,
      ]);
      await tx.run("UPDATE cloud_files SET deleted_at = ?, updated_at = ? WHERE org_id = ? AND filespace_id = ? AND deleted_at IS NULL", [
        input.now,
        input.now,
        input.orgId,
        input.id,
      ]);
      return { changed: 1 };
    },
    { userId: input.userId },
  );
}

export async function findCloudFile(
  ctx: AppContext,
  orgId: string,
  filespaceId: string,
  id: string,
): Promise<CloudFileRow | undefined> {
  return (
    (await ctx.dbPort.get<CloudFileRow>(
      "SELECT * FROM cloud_files WHERE org_id = ? AND filespace_id = ? AND id = ? AND deleted_at IS NULL",
      [orgId, filespaceId, id],
    )) ?? undefined
  );
}

export async function findCloudFileByPath(
  ctx: AppContext,
  orgId: string,
  filespaceId: string,
  path: string,
): Promise<CloudFileRow | undefined> {
  return (
    (await ctx.dbPort.get<CloudFileRow>(
      "SELECT * FROM cloud_files WHERE org_id = ? AND filespace_id = ? AND path = ? AND deleted_at IS NULL",
      [orgId, filespaceId, path],
    )) ?? undefined
  );
}

export async function upsertCloudFile(
  ctx: AppContext,
  input: {
    orgId: string;
    filespaceId: string;
    path: string;
    name: string;
    isDir: boolean;
    contentType: string | null;
    size: number;
    sha256: string | null;
    storageKey: string | null;
    userId: string;
    now: number;
  },
): Promise<CloudFileRow> {
  return ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      const existing = await tx.get<CloudFileRow>(
        "SELECT * FROM cloud_files WHERE org_id = ? AND filespace_id = ? AND path = ?",
        [input.orgId, input.filespaceId, input.path],
      );
      if (existing) {
        await tx.run(
          `UPDATE cloud_files
              SET name = ?, is_dir = ?, content_type = ?, size = ?, sha256 = ?, storage_key = ?, deleted_at = NULL, updated_at = ?
            WHERE org_id = ? AND filespace_id = ? AND path = ?`,
          [input.name, input.isDir, input.contentType, input.size, input.sha256, input.storageKey, input.now, input.orgId, input.filespaceId, input.path],
        );
      } else {
        await tx.run(
          `INSERT INTO cloud_files
             (id, org_id, filespace_id, path, name, is_dir, content_type, size, sha256, storage_key, created_by, deleted_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
          [randomId(), input.orgId, input.filespaceId, input.path, input.name, input.isDir, input.contentType, input.size, input.sha256, input.storageKey, input.userId, input.now, input.now],
        );
      }
      const row = await tx.get<CloudFileRow>(
        "SELECT * FROM cloud_files WHERE org_id = ? AND filespace_id = ? AND path = ?",
        [input.orgId, input.filespaceId, input.path],
      );
      if (!row) throw new ApiError({ code: "internal_error", message: "cloud file upsert did not persist" });
      return row;
    },
    { userId: input.userId },
  );
}

export async function listCloudFiles(
  ctx: AppContext,
  input: { orgId: string; filespaceId: string; prefix: string; limit: number; offset: number },
): Promise<{ rows: CloudFileRow[]; nextOffset: number | null }> {
  const params: unknown[] = [input.orgId, input.filespaceId];
  const where = ["org_id = ?", "filespace_id = ?", "deleted_at IS NULL"];
  if (input.prefix) {
    where.push("path LIKE ? ESCAPE '\\'");
    params.push(`${input.prefix.replace(/[\\%_]/g, "\\$&")}%`);
  }
  params.push(input.limit + 1, input.offset);
  const rows = await ctx.dbPort.all<CloudFileRow>(
    `SELECT * FROM cloud_files WHERE ${where.join(" AND ")} ORDER BY path ASC, id ASC LIMIT ? OFFSET ?`,
    params,
  );
  const hasMore = rows.length > input.limit;
  return { rows: hasMore ? rows.slice(0, input.limit) : rows, nextOffset: hasMore ? input.offset + input.limit : null };
}

export async function softDeleteCloudFile(
  ctx: AppContext,
  input: { orgId: string; filespaceId: string; id: string; userId: string; now: number },
): Promise<{ changed: number; row: CloudFileRow | undefined }> {
  return ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      const row = await tx.get<CloudFileRow>(
        "SELECT * FROM cloud_files WHERE org_id = ? AND filespace_id = ? AND id = ? AND deleted_at IS NULL",
        [input.orgId, input.filespaceId, input.id],
      );
      if (!row) return { changed: 0, row: undefined };
      await tx.run("UPDATE cloud_files SET deleted_at = ?, updated_at = ? WHERE org_id = ? AND filespace_id = ? AND id = ?", [
        input.now,
        input.now,
        input.orgId,
        input.filespaceId,
        input.id,
      ]);
      const updated = await tx.get<CloudFileRow>(
        "SELECT * FROM cloud_files WHERE org_id = ? AND filespace_id = ? AND id = ?",
        [input.orgId, input.filespaceId, input.id],
      );
      return { changed: 1, row: updated ?? row };
    },
    { userId: input.userId },
  );
}
