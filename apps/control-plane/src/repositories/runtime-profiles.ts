// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import { randomId } from "../lib/crypto";

export interface RuntimeProfileRow {
  id: string;
  org_id: string | null;
  name: string;
  mode: "shared" | "dedicated";
  status: "active" | "inactive";
  resource_spec: unknown;
  image: string;
  network_policy_template_ref: string;
  storage_spec: unknown;
  quota: unknown;
  security_context: unknown;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

const SECRET_KEY_PATTERN = /(secret|password|passwd|token|private[_-]?key|credential|api[_-]?key|client[_-]?secret)/iu;

export class RuntimeProfileSecretError extends Error {
  readonly code = "validation_failed";
}

export function assertNoRuntimeProfileSecrets(value: unknown, path = "runtime_profile"): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoRuntimeProfileSecrets(item, path + "[" + index + "]"));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      throw new RuntimeProfileSecretError(path + "." + key + " is secret-like and must be supplied through a secret reference");
    }
    assertNoRuntimeProfileSecrets(child, path + "." + key);
  }
}

export function redactRuntimeProfileSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactRuntimeProfileSecrets);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, child]) => [
      key,
      SECRET_KEY_PATTERN.test(key) ? "[REDACTED]" : redactRuntimeProfileSecrets(child),
    ]),
  );
}

export function jsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

export async function findRuntimeProfile(
  ctx: AppContext,
  orgId: string,
  id: string,
): Promise<RuntimeProfileRow | null> {
  return ctx.dbPort.get<RuntimeProfileRow>(
    "SELECT * FROM runtime_profiles WHERE id = ? AND (org_id IS NULL OR org_id = ?)",
    [id, orgId],
  );
}

export async function listRuntimeProfiles(
  ctx: AppContext,
  orgId: string,
  filter: { mode?: "shared" | "dedicated"; status?: "active" | "inactive"; q?: string } = {},
): Promise<RuntimeProfileRow[]> {
  const where = ["(org_id IS NULL OR org_id = ?)"];
  const params: unknown[] = [orgId];
  if (filter.mode) {
    where.push("mode = ?");
    params.push(filter.mode);
  }
  if (filter.status) {
    where.push("status = ?");
    params.push(filter.status);
  }
  if (filter.q) {
    where.push("name LIKE ?");
    params.push(`%${filter.q}%`);
  }
  return ctx.dbPort.all<RuntimeProfileRow>(
    `SELECT * FROM runtime_profiles WHERE ${where.join(" AND ")}
      ORDER BY CASE WHEN org_id IS NULL THEN 0 ELSE 1 END, created_at DESC, id`,
    params,
  );
}

export async function insertRuntimeProfile(
  ctx: AppContext,
  input: {
    orgId: string;
    name: string;
    mode: "shared" | "dedicated";
    status: "active" | "inactive";
    resourceSpec: unknown;
    image: string;
    networkPolicyTemplateRef: string;
    storageSpec: unknown;
    quota: unknown;
    securityContext: unknown;
    actorId: string;
    now: number;
  },
): Promise<RuntimeProfileRow> {
  for (const value of [input.resourceSpec, input.storageSpec, input.quota, input.securityContext]) {
    assertNoRuntimeProfileSecrets(value);
  }
  const id = randomId();
  await ctx.dbPort.withTenant(
    input.orgId,
    (tx) =>
      tx.run(
        `INSERT INTO runtime_profiles
          (id, org_id, name, mode, status, resource_spec, image, network_policy_template_ref,
           storage_spec, quota, security_context, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.orgId,
          input.name,
          input.mode,
          input.status,
          JSON.stringify(input.resourceSpec),
          input.image,
          input.networkPolicyTemplateRef,
          JSON.stringify(input.storageSpec),
          JSON.stringify(input.quota),
          JSON.stringify(input.securityContext),
          input.actorId,
          input.now,
          input.now,
        ],
      ),
    { userId: input.actorId },
  );
  const row = await findRuntimeProfile(ctx, input.orgId, id);
  if (!row || row.org_id !== input.orgId) throw new Error("runtime profile insert failed");
  return row;
}

export async function updateRuntimeProfile(
  ctx: AppContext,
  input: {
    orgId: string;
    id: string;
    name?: string;
    mode?: "shared" | "dedicated";
    status?: "active" | "inactive";
    resourceSpec?: unknown;
    image?: string;
    networkPolicyTemplateRef?: string;
    storageSpec?: unknown;
    quota?: unknown;
    securityContext?: unknown;
    actorId: string;
    now: number;
  },
): Promise<RuntimeProfileRow | null> {
  for (const value of [input.resourceSpec, input.storageSpec, input.quota, input.securityContext]) {
    if (value !== undefined) assertNoRuntimeProfileSecrets(value);
  }
  const current = await findRuntimeProfile(ctx, input.orgId, input.id);
  if (!current || current.org_id !== input.orgId) return null;
  await ctx.dbPort.withTenant(
    input.orgId,
    (tx) =>
      tx.run(
        `UPDATE runtime_profiles
            SET name = ?, mode = ?, status = ?, resource_spec = ?, image = ?,
                network_policy_template_ref = ?, storage_spec = ?, quota = ?,
                security_context = ?, updated_at = ?
          WHERE org_id = ? AND id = ?`,
        [
          input.name ?? current.name,
          input.mode ?? current.mode,
          input.status ?? current.status,
          JSON.stringify(input.resourceSpec === undefined ? jsonValue(current.resource_spec) : input.resourceSpec),
          input.image ?? current.image,
          input.networkPolicyTemplateRef ?? current.network_policy_template_ref,
          JSON.stringify(input.storageSpec === undefined ? jsonValue(current.storage_spec) : input.storageSpec),
          JSON.stringify(input.quota === undefined ? jsonValue(current.quota) : input.quota),
          JSON.stringify(input.securityContext === undefined ? jsonValue(current.security_context) : input.securityContext),
          input.now,
          input.orgId,
          input.id,
        ],
      ),
    { userId: input.actorId },
  );
  return findRuntimeProfile(ctx, input.orgId, input.id);
}
