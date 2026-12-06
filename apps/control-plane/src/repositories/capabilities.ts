// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import { randomId } from "../lib/crypto";

export interface CapabilityRow {
  id: string;
  org_id: string | null;
  team_id: string | null;
  key: string;
  name: string;
  description: string | null;
  category: string;
  version: string;
  schema: unknown;
  enabled: boolean;
  created_at: number;
  updated_at: number;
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
}

/**
 * Unified capability catalogue (P0-M1 basic CRUD). Satellite centers attach by
 * `(capability_id, capability_version)`; M1 does not wire those centers yet.
 */
export async function listCapabilities(ctx: AppContext, orgId: string): Promise<CapabilityRow[]> {
  return ctx.dbPort.withTenant(
    orgId,
    (tx) =>
      tx.all<CapabilityRow>(
        "SELECT * FROM capabilities WHERE org_id IS NULL OR org_id = ? ORDER BY category, key, version",
        [orgId],
      ),
    { userId: undefined },
  );
}

export async function getCapability(ctx: AppContext, orgId: string, id: string): Promise<CapabilityRow | null> {
  return ctx.dbPort.withTenant(orgId, (tx) =>
    tx.get<CapabilityRow>("SELECT * FROM capabilities WHERE id = ? AND (org_id IS NULL OR org_id = ?)", [id, orgId]),
  );
}

export async function createCapability(ctx: AppContext, orgId: string, input: CapabilityInput): Promise<CapabilityRow> {
  const now = Date.now();
  const id = randomId();
  await ctx.dbPort.withTenant(orgId, (tx) =>
    tx.run(
      `INSERT INTO capabilities (id, org_id, team_id, key, name, description, category, version, schema, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        input.enabled === false ? 0 : 1,
        now,
        now,
      ],
    ),
  );
  const created = await getCapability(ctx, orgId, id);
  if (!created) throw new Error("capability creation failed");
  return created;
}

export async function updateCapability(
  ctx: AppContext,
  orgId: string,
  id: string,
  patch: Partial<CapabilityInput>,
): Promise<CapabilityRow | null> {
  const now = Date.now();
  await ctx.dbPort.withTenant(
    orgId,
    (tx) =>
      tx.run(
        `UPDATE capabilities SET
          name = COALESCE(?, name),
          description = COALESCE(?, description),
          category = COALESCE(?, category),
          schema = COALESCE(?, schema),
          enabled = COALESCE(?, enabled),
          team_id = COALESCE(?, team_id),
          updated_at = ?
         WHERE id = ? AND org_id = ?`,
        [
          patch.name ?? null,
          patch.description === undefined ? null : patch.description,
          patch.category ?? null,
          patch.schema === undefined ? null : patch.schema ? JSON.stringify(patch.schema) : null,
          patch.enabled === undefined ? null : patch.enabled ? 1 : 0,
          patch.teamId === undefined ? null : patch.teamId,
          now,
          id,
          orgId,
        ],
      ),
    { userId: undefined },
  );
  return getCapability(ctx, orgId, id);
}

export async function deleteCapability(ctx: AppContext, orgId: string, id: string): Promise<boolean> {
  const result = await ctx.dbPort.withTenant(orgId, (tx) =>
    tx.run("DELETE FROM capabilities WHERE id = ? AND org_id = ?", [id, orgId]),
  );
  return result.changes > 0;
}
