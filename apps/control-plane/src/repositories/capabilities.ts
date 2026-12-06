// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import type { DatabasePort } from "../db/port";
import { randomId } from "../lib/crypto";

/**
 * P0-M3 unified capability catalogue persistence.
 *
 * `capabilities` is the catalogue row (metadata, lifecycle, visibility); `capability_versions`
 * holds immutable content versions; `capability_grants` holds explicit subject/action grants.
 * All SQL lives here (or in the migration); routes never embed SQL.
 */

export const CAPABILITY_ACTIONS = ["view", "use", "run", "publish", "manage"] as const;
export type CapabilityAction = (typeof CAPABILITY_ACTIONS)[number];

export type CapabilityVisibility = "private" | "team" | "org";
export type CapabilityLifecycle = "active" | "deprecated" | "offline";
export type CapabilityVersionStatus = "draft" | "published" | "rolled_back";
export type CapabilitySubjectType = "team" | "user";

export interface CapabilityRow {
  id: string;
  org_id: string | null;
  team_id: string | null;
  key: string;
  name: string;
  description: string | null;
  category: string;
  /** Legacy M1 text version, kept as the current published version label for satellite FKs. */
  version: string;
  schema: unknown;
  enabled: boolean | number;
  current_version: number | null;
  published_at: number | null;
  visibility: CapabilityVisibility;
  status: CapabilityLifecycle;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

export interface CapabilityVersionRow {
  id: string;
  org_id: string;
  capability_id: string;
  version: number;
  content: unknown;
  content_hash: string;
  status: CapabilityVersionStatus;
  created_by: string | null;
  created_at: number;
  published_at: number | null;
}

export interface CapabilityGrantRow {
  id: string;
  org_id: string;
  team_id: string | null;
  capability_id: string;
  capability_version: string;
  subject_type: CapabilitySubjectType;
  subject_id: string | null;
  granted_by: string | null;
  actions: unknown;
  reason: string | null;
  expires_at: number | null;
  created_at: number;
  revoked_at: number | null;
}

export interface CapabilityChangeEventRow {
  seq: number;
  topic: string;
  payload: unknown;
  created_at: number;
}

export interface CapabilityInput {
  key: string;
  name: string;
  description?: string | null;
  category?: string;
  version?: string;
  schema?: Record<string, unknown> | null;
  enabled?: boolean;
  teamId?: string | null;
  visibility?: CapabilityVisibility;
  createdBy?: string | null;
}

export interface CapabilityListFilter {
  type?: string;
  status?: string;
  q?: string;
  /** Caller visibility context: org_admin sees everything in the tenant. */
  userId?: string;
  role?: string;
  limit?: number;
  cursor?: string;
}

export function parseJsonValue<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

export function serializeCapability(row: CapabilityRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    team_id: row.team_id,
    key: row.key,
    name: row.name,
    description: row.description,
    category: row.category,
    type: row.category,
    version: row.version,
    current_version: row.current_version,
    schema: parseJsonValue<Record<string, unknown> | null>(row.schema, null),
    enabled: Boolean(row.enabled),
    visibility: row.visibility ?? "private",
    status: row.status ?? "active",
    created_by: row.created_by,
    published_at: row.published_at ? new Date(row.published_at).toISOString() : null,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

export function serializeCapabilityVersion(row: CapabilityVersionRow) {
  return {
    id: row.id,
    capability_id: row.capability_id,
    version: row.version,
    content: parseJsonValue<Record<string, unknown>>(row.content, {}),
    content_hash: row.content_hash,
    status: row.status,
    created_by: row.created_by,
    created_at: new Date(row.created_at).toISOString(),
    published_at: row.published_at ? new Date(row.published_at).toISOString() : null,
  };
}

export function serializeCapabilityGrant(row: CapabilityGrantRow) {
  return {
    id: row.id,
    capability_id: row.capability_id,
    capability_version: row.capability_version,
    subject_type: row.subject_type,
    subject_id: row.subject_id,
    actions: parseJsonValue<string[]>(row.actions, []),
    reason: row.reason,
    granted_by: row.granted_by,
    team_id: row.team_id,
    expires_at: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    created_at: new Date(row.created_at).toISOString(),
    revoked_at: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
  };
}

// ---------------------------------------------------------------------------
// Catalogue reads
// ---------------------------------------------------------------------------

export async function listCapabilities(ctx: AppContext, orgId: string, filter: CapabilityListFilter = {}): Promise<CapabilityRow[]> {
  const { rows } = await queryCapabilities(ctx.dbPort, orgId, filter);
  return rows;
}

export async function queryCapabilities(
  db: DatabasePort,
  orgId: string,
  filter: CapabilityListFilter = {},
): Promise<{ rows: CapabilityRow[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(filter.limit ?? 20, 1), 100);
  const offset = Math.max(Number.parseInt(filter.cursor ?? "0", 10) || 0, 0);
  const clauses = ["org_id = ?"];
  const params: unknown[] = [orgId];
  if (filter.type) {
    clauses.push("category = ?");
    params.push(filter.type);
  }
  if (filter.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter.q) {
    clauses.push("(lower(key) LIKE ? OR lower(name) LIKE ? OR lower(COALESCE(description, '')) LIKE ?)");
    const like = `%${filter.q.toLowerCase()}%`;
    params.push(like, like, like);
  }
  // Tenant visibility: org_admin sees the whole tenant; other roles rely on visibility rules.
  clauses.push(
    `(? = 'org_admin'
      OR visibility = 'org'
      OR (visibility = 'team' AND team_id IS NOT NULL AND team_id IN (SELECT team_id FROM team_members WHERE org_id = ? AND user_id = ?))
      OR (visibility = 'private' AND created_by = ?))`,
  );
  params.push(filter.role ?? "", orgId, filter.userId ?? "", filter.userId ?? "");
  params.push(limit + 1, offset);
  const rows = await db.withTenant(orgId, (tx) =>
    tx.all<CapabilityRow>(
      `SELECT * FROM capabilities WHERE ${clauses.join(" AND ")}
       ORDER BY created_at DESC, id LIMIT ? OFFSET ?`,
      params,
    ),
    { userId: filter.userId },
  );
  const page = rows.slice(0, limit);
  return { rows: page, nextCursor: rows.length > limit ? String(offset + limit) : null };
}

export async function getCapability(ctx: AppContext, orgId: string, id: string): Promise<CapabilityRow | null> {
  return ctx.dbPort.withTenant(
    orgId,
    (tx) => tx.get<CapabilityRow>("SELECT * FROM capabilities WHERE id = ? AND org_id = ?", [id, orgId]),
    { userId: undefined },
  );
}

export async function getCapabilityDb(db: DatabasePort, orgId: string, id: string): Promise<CapabilityRow | null> {
  return db.get<CapabilityRow>("SELECT * FROM capabilities WHERE id = ? AND org_id = ?", [id, orgId]);
}

export async function createCapability(ctx: AppContext, orgId: string, input: CapabilityInput): Promise<CapabilityRow> {
  const id = randomId();
  await ctx.dbPort.withTenant(orgId, (tx) => createCapabilityDb(tx, orgId, id, input));
  const created = await getCapability(ctx, orgId, id);
  if (!created) throw new Error("capability creation failed");
  return created;
}

/** Low-level insert used by services that create the row + initial version in one transaction. */
export async function createCapabilityDb(
  db: DatabasePort,
  orgId: string,
  id: string,
  input: CapabilityInput,
): Promise<void> {
  const now = Date.now();
  await db.run(
    `INSERT INTO capabilities (id, org_id, team_id, key, name, description, category, version, schema, enabled,
      current_version, published_at, visibility, status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, 'active', ?, ?, ?)`,
    [
      id,
      orgId,
      input.teamId ?? null,
      input.key,
      input.name,
      input.description ?? null,
      input.category ?? "general",
      input.version ?? "1",
      input.schema ? JSON.stringify(input.schema) : null,
      input.enabled === false ? false : true,
      input.visibility ?? "private",
      input.createdBy ?? null,
      now,
      now,
    ],
  );
}

export async function updateCapability(
  ctx: AppContext,
  orgId: string,
  id: string,
  patch: Partial<CapabilityInput> & { status?: CapabilityLifecycle },
): Promise<CapabilityRow | null> {
  const now = Date.now();
  await ctx.dbPort.withTenant(orgId, (tx) =>
    tx.run(
      `UPDATE capabilities SET
        name = COALESCE(?, name),
        description = COALESCE(?, description),
        category = COALESCE(?, category),
        schema = COALESCE(?, schema),
        enabled = COALESCE(?, enabled),
        team_id = COALESCE(?, team_id),
        visibility = COALESCE(?, visibility),
        status = COALESCE(?, status),
        updated_at = ?
       WHERE id = ? AND org_id = ?`,
      [
        patch.name ?? null,
        patch.description === undefined ? null : patch.description,
        patch.category ?? null,
        patch.schema === undefined ? null : patch.schema ? JSON.stringify(patch.schema) : null,
        patch.enabled === undefined ? null : patch.enabled ? true : false,
        patch.teamId === undefined ? null : patch.teamId,
        patch.visibility ?? null,
        patch.status ?? null,
        now,
        id,
        orgId,
      ],
    ),
  );
  return getCapability(ctx, orgId, id);
}

export async function updateCapabilityCatalog(
  db: DatabasePort,
  orgId: string,
  id: string,
  patch: {
    version?: string;
    currentVersion?: number | null;
    publishedAt?: number | null;
    status?: CapabilityLifecycle;
    enabled?: boolean;
    updatedAt: number;
  },
): Promise<void> {
  await db.run(
    `UPDATE capabilities SET
      version = COALESCE(?, version),
      current_version = COALESCE(?, current_version),
      published_at = COALESCE(?, published_at),
      status = COALESCE(?, status),
      enabled = COALESCE(?, enabled),
      updated_at = ?
     WHERE id = ? AND org_id = ?`,
    [
      patch.version ?? null,
      patch.currentVersion ?? null,
      patch.publishedAt ?? null,
      patch.status ?? null,
      patch.enabled === undefined ? null : patch.enabled,
      patch.updatedAt,
      id,
      orgId,
    ],
  );
}

export async function deleteCapability(ctx: AppContext, orgId: string, id: string): Promise<boolean> {
  const result = await ctx.dbPort.withTenant(orgId, (tx) =>
    tx.run("DELETE FROM capabilities WHERE id = ? AND org_id = ?", [id, orgId]),
  );
  return result.changes > 0;
}

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

export async function listCapabilityVersions(db: DatabasePort, orgId: string, capabilityId: string): Promise<CapabilityVersionRow[]> {
  return db.withTenant(orgId, (tx) =>
    tx.all<CapabilityVersionRow>(
      "SELECT * FROM capability_versions WHERE org_id = ? AND capability_id = ? ORDER BY version",
      [orgId, capabilityId],
    ),
  );
}

export async function getCapabilityVersion(
  db: DatabasePort,
  orgId: string,
  capabilityId: string,
  version: number,
): Promise<CapabilityVersionRow | null> {
  return db.withTenant(orgId, (tx) => getCapabilityVersionDb(tx, orgId, capabilityId, version));
}

/** Raw variant for use inside an already-open transaction (no nested tenant wrapper). */
export async function getCapabilityVersionDb(
  db: DatabasePort,
  orgId: string,
  capabilityId: string,
  version: number,
): Promise<CapabilityVersionRow | null> {
  return db.get<CapabilityVersionRow>(
    "SELECT * FROM capability_versions WHERE org_id = ? AND capability_id = ? AND version = ?",
    [orgId, capabilityId, version],
  );
}

export async function nextCapabilityVersionNumber(db: DatabasePort, orgId: string, capabilityId: string): Promise<number> {
  const row = await db.get<{ max_version: number | string | null }>(
    "SELECT MAX(version) AS max_version FROM capability_versions WHERE org_id = ? AND capability_id = ?",
    [orgId, capabilityId],
  );
  return Number(row?.max_version ?? 0) + 1;
}

export async function insertCapabilityVersion(
  db: DatabasePort,
  input: {
    orgId: string;
    capabilityId: string;
    version: number;
    content: unknown;
    contentHash: string;
    status: CapabilityVersionStatus;
    createdBy: string | null;
    now: number;
    publishedAt?: number | null;
  },
): Promise<string> {
  const id = randomId();
  await db.run(
    `INSERT INTO capability_versions (id, org_id, capability_id, version, content, content_hash, status, created_by, created_at, published_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.orgId,
      input.capabilityId,
      input.version,
      JSON.stringify(input.content ?? {}),
      input.contentHash,
      input.status,
      input.createdBy,
      input.now,
      input.publishedAt ?? null,
    ],
  );
  return id;
}

export async function setCapabilityVersionStatus(
  db: DatabasePort,
  orgId: string,
  versionId: string,
  status: CapabilityVersionStatus,
  publishedAt: number | null,
): Promise<void> {
  await db.run(
    "UPDATE capability_versions SET status = ?, published_at = COALESCE(?, published_at) WHERE id = ? AND org_id = ?",
    [status, publishedAt, versionId, orgId],
  );
}

// ---------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------

export async function listCapabilityGrants(
  db: DatabasePort,
  orgId: string,
  filter: { capabilityId?: string; subjectType?: string; includeRevoked?: boolean } = {},
): Promise<CapabilityGrantRow[]> {
  const clauses = ["org_id = ?"];
  const params: unknown[] = [orgId];
  if (filter.capabilityId) {
    clauses.push("capability_id = ?");
    params.push(filter.capabilityId);
  }
  if (filter.subjectType) {
    clauses.push("subject_type = ?");
    params.push(filter.subjectType);
  }
  if (!filter.includeRevoked) clauses.push("revoked_at IS NULL");
  return db.withTenant(orgId, (tx) =>
    tx.all<CapabilityGrantRow>(
      `SELECT * FROM capability_grants WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC`,
      params,
    ),
  );
}

export async function listActiveGrantsForCapability(
  db: DatabasePort,
  orgId: string,
  capabilityId: string,
): Promise<CapabilityGrantRow[]> {
  return db.withTenant(orgId, (tx) =>
    tx.all<CapabilityGrantRow>(
      "SELECT * FROM capability_grants WHERE org_id = ? AND capability_id = ? AND revoked_at IS NULL",
      [orgId, capabilityId],
    ),
  );
}

export async function getCapabilityGrant(db: DatabasePort, orgId: string, grantId: string): Promise<CapabilityGrantRow | null> {
  return db.withTenant(orgId, (tx) =>
    tx.get<CapabilityGrantRow>("SELECT * FROM capability_grants WHERE id = ? AND org_id = ?", [grantId, orgId]),
  );
}

export async function insertCapabilityGrant(
  db: DatabasePort,
  input: {
    orgId: string;
    teamId: string | null;
    capabilityId: string;
    capabilityVersion: string;
    subjectType: CapabilitySubjectType;
    subjectId: string;
    actions: string[];
    reason: string | null;
    grantedBy: string;
    expiresAt: number | null;
    now: number;
  },
): Promise<string> {
  const id = randomId();
  await db.run(
    `INSERT INTO capability_grants (id, org_id, team_id, capability_id, capability_version, subject_type, subject_id,
       granted_by, actions, reason, expires_at, created_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    [
      id,
      input.orgId,
      input.teamId,
      input.capabilityId,
      input.capabilityVersion,
      input.subjectType,
      input.subjectId,
      input.grantedBy,
      JSON.stringify(input.actions),
      input.reason,
      input.expiresAt,
      input.now,
    ],
  );
  return id;
}

export async function revokeCapabilityGrant(db: DatabasePort, orgId: string, grantId: string, now: number): Promise<boolean> {
  const result = await db.run(
    "UPDATE capability_grants SET revoked_at = ? WHERE id = ? AND org_id = ? AND revoked_at IS NULL",
    [now, grantId, orgId],
  );
  return result.changes > 0;
}

export async function revokeAllGrantsForCapability(db: DatabasePort, orgId: string, capabilityId: string, now: number): Promise<number> {
  const result = await db.run(
    "UPDATE capability_grants SET revoked_at = ? WHERE org_id = ? AND capability_id = ? AND revoked_at IS NULL",
    [now, orgId, capabilityId],
  );
  return result.changes;
}

export async function repointActiveGrantsVersion(
  db: DatabasePort,
  orgId: string,
  capabilityId: string,
  capabilityVersion: string,
): Promise<number> {
  const result = await db.run(
    "UPDATE capability_grants SET capability_version = ? WHERE org_id = ? AND capability_id = ? AND revoked_at IS NULL",
    [capabilityVersion, orgId, capabilityId],
  );
  return result.changes;
}

export async function countActiveGrantsForCapability(db: DatabasePort, orgId: string, capabilityId: string): Promise<number> {
  const row = await db.get<{ c: number | string }>(
    "SELECT COUNT(*) AS c FROM capability_grants WHERE org_id = ? AND capability_id = ? AND revoked_at IS NULL",
    [orgId, capabilityId],
  );
  return Number(row?.c ?? 0);
}

/**
 * Internal P1 change feed. The route remains transport-only; outbox filtering and the
 * tenant-scoped read live here with the rest of capability persistence.
 */
export async function listCapabilityChangeEvents(
  db: DatabasePort,
  orgId: string,
  since: number,
  limit: number,
): Promise<CapabilityChangeEventRow[]> {
  return db.withTenant(
    orgId,
    (tx) =>
      tx.all<CapabilityChangeEventRow>(
        `SELECT seq, topic, payload, created_at FROM outbox_events
          WHERE org_id = ? AND seq > ? AND topic IN ('capability.published','capability.deprecated','capability.offline')
          ORDER BY seq LIMIT ?`,
        [orgId, since, limit],
      ),
    { userId: undefined },
  );
}
