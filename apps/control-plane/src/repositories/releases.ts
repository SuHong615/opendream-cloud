// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import { randomId, sha256Hex } from "../lib/crypto";
import { enqueueOutboxOn } from "../services/outbox";

export type ReleaseKind = "employee" | "application" | "workflow" | "legion";
export type ReleaseStatus = "draft" | "building" | "testing" | "evaluated" | "published" | "deprecated";

export interface ReleaseRow {
  id: string;
  org_id: string;
  team_id: string;
  kind: ReleaseKind;
  resource_id: string;
  version: number;
  content_hash: string;
  manifest: unknown;
  status: ReleaseStatus;
  idempotency_key: string | null;
  idempotency_hash: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  deprecated_at: number | null;
}

export class ReleaseIdempotencyConflictError extends Error {
  readonly code = "idempotency_conflict";
}

export class ReleaseContentConflictError extends Error {
  readonly code = "conflict";
  readonly reason = "duplicate_release_content";
}

export function releasePayloadHash(input: { kind: ReleaseKind; manifest: unknown; contentHash: string }): string {
  return sha256Hex(JSON.stringify({ kind: input.kind, manifest: input.manifest, content_hash: input.contentHash }));
}

export async function findRelease(ctx: AppContext, orgId: string, id: string): Promise<ReleaseRow | null> {
  return ctx.dbPort.get<ReleaseRow>("SELECT * FROM releases WHERE org_id = ? AND id = ?", [orgId, id]);
}

export async function findReleaseByIdempotency(
  ctx: AppContext,
  orgId: string,
  kind: ReleaseKind,
  resourceId: string,
  key: string,
): Promise<ReleaseRow | null> {
  return ctx.dbPort.get<ReleaseRow>(
    "SELECT * FROM releases WHERE org_id = ? AND kind = ? AND resource_id = ? AND idempotency_key = ?",
    [orgId, kind, resourceId, key],
  );
}

export async function listReleases(
  ctx: AppContext,
  orgId: string,
  resourceId: string,
  kind: ReleaseKind = "application",
): Promise<ReleaseRow[]> {
  return ctx.dbPort.all<ReleaseRow>(
    "SELECT * FROM releases WHERE org_id = ? AND resource_id = ? AND kind = ? ORDER BY version DESC, created_at DESC",
    [orgId, resourceId, kind],
  );
}

/** Version allocation and idempotency check share one transaction and one release-stream lock. */
export async function insertReleaseDraft(
  ctx: AppContext,
  input: {
    orgId: string;
    teamId: string;
    kind: ReleaseKind;
    resourceId: string;
    contentHash: string;
    manifest: unknown;
    idempotencyKey: string;
    idempotencyHash: string;
    actorId: string;
    now: number;
  },
): Promise<{ row: ReleaseRow; replayed: boolean }> {
  const id = randomId();
  return ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      if (tx.dialect === "postgres") {
        const lockKey = "release:" + input.orgId + ":" + input.kind + ":" + input.resourceId;
        await tx.run("SELECT pg_advisory_xact_lock(hashtext(?))", [lockKey]);
      }
      const existing = await tx.get<ReleaseRow>(
        "SELECT * FROM releases WHERE org_id = ? AND kind = ? AND resource_id = ? AND idempotency_key = ?",
        [input.orgId, input.kind, input.resourceId, input.idempotencyKey],
      );
      if (existing) {
        if (existing.idempotency_hash !== input.idempotencyHash) {
          throw new ReleaseIdempotencyConflictError("idempotency key reused with a different release payload");
        }
        return { row: existing, replayed: true };
      }
      const duplicate = await tx.get<ReleaseRow>(
        "SELECT * FROM releases WHERE org_id = ? AND kind = ? AND resource_id = ? AND content_hash = ? LIMIT 1",
        [input.orgId, input.kind, input.resourceId, input.contentHash],
      );
      if (duplicate) {
        throw new ReleaseContentConflictError("duplicate release content already exists for this application");
      }
      const latest = await tx.get<{ version: number | null }>(
        "SELECT MAX(version) AS version FROM releases WHERE org_id = ? AND kind = ? AND resource_id = ?",
        [input.orgId, input.kind, input.resourceId],
      );
      const version = Number(latest?.version ?? 0) + 1;
      await tx.run(
        "INSERT INTO releases (id, org_id, team_id, kind, resource_id, version, content_hash, manifest, status, idempotency_key, idempotency_hash, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)",
        [id, input.orgId, input.teamId, input.kind, input.resourceId, version, input.contentHash, JSON.stringify(input.manifest), input.idempotencyKey, input.idempotencyHash, input.actorId, input.now, input.now],
      );
      const row = await tx.get<ReleaseRow>("SELECT * FROM releases WHERE org_id = ? AND id = ?", [input.orgId, id]);
      if (!row) throw new Error("release insert failed");
      return { row, replayed: false };
    },
    { userId: input.actorId },
  );
}

export async function markReleasePublished(
  ctx: AppContext,
  input: { orgId: string; id: string; actorId: string; requestId: string; now: number },
): Promise<{ row: ReleaseRow; changed: boolean } | null> {
  return ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      const lock = tx.dialect === "postgres" ? " FOR UPDATE" : "";
      const current = await tx.get<ReleaseRow>(
        "SELECT * FROM releases WHERE org_id = ? AND id = ?" + lock,
        [input.orgId, input.id],
      );
      if (!current) return null;
      if (current.status === "published") return { row: current, changed: false };
      if (!["draft", "building", "testing", "evaluated"].includes(current.status)) return null;
      const result = await tx.run(
        "UPDATE releases SET status = 'published', updated_at = ? WHERE org_id = ? AND id = ? AND status = ?",
        [input.now, input.orgId, input.id, current.status],
      );
      if (result.changes !== 1) return null;
      await enqueueOutboxOn(tx, "app.release.published", {
        release_id: current.id,
        org_id: current.org_id,
        kind: current.kind,
        resource_id: current.resource_id,
        version: current.version,
        content_hash: current.content_hash,
        request_id: input.requestId,
      }, current.org_id);
      const row = await tx.get<ReleaseRow>("SELECT * FROM releases WHERE org_id = ? AND id = ?", [input.orgId, input.id]);
      return row ? { row, changed: true } : null;
    },
    { userId: input.actorId },
  );
}

export async function markReleaseDeprecated(
  ctx: AppContext,
  input: { orgId: string; id: string; actorId: string; now: number },
): Promise<{ row: ReleaseRow; changed: boolean } | null> {
  return ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      const lock = tx.dialect === "postgres" ? " FOR UPDATE" : "";
      const current = await tx.get<ReleaseRow>(
        "SELECT * FROM releases WHERE org_id = ? AND id = ?" + lock,
        [input.orgId, input.id],
      );
      if (!current) return null;
      if (current.status === "deprecated") return { row: current, changed: false };
      if (current.status !== "published") return null;
      const result = await tx.run(
        "UPDATE releases SET status = 'deprecated', deprecated_at = ?, updated_at = ? WHERE org_id = ? AND id = ? AND status = 'published'",
        [input.now, input.now, input.orgId, input.id],
      );
      if (result.changes !== 1) return null;
      await enqueueOutboxOn(tx, "app.release.deprecated", {
        release_id: current.id,
        org_id: current.org_id,
        kind: current.kind,
        resource_id: current.resource_id,
        version: current.version,
      }, current.org_id);
      const row = await tx.get<ReleaseRow>("SELECT * FROM releases WHERE org_id = ? AND id = ?", [input.orgId, input.id]);
      return row ? { row, changed: true } : null;
    },
    { userId: input.actorId },
  );
}

export async function latestPublishedRelease(
  ctx: AppContext,
  orgId: string,
  resourceId: string,
  beforeVersion?: number,
): Promise<ReleaseRow | null> {
  const versionClause = beforeVersion === undefined ? "" : "AND version < ?";
  return ctx.dbPort.get<ReleaseRow>(
    "SELECT * FROM releases WHERE org_id = ? AND kind = 'application' AND resource_id = ? AND status IN ('published','deprecated') " + versionClause + " ORDER BY version DESC LIMIT 1",
    beforeVersion === undefined ? [orgId, resourceId] : [orgId, resourceId, beforeVersion],
  );
}
