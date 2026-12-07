// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { DatabasePort } from "../db/port";

export const DEFAULT_RUNTIME_QUOTA = {
  vcpu: 12,
  memoryMb: 24 * 1024,
  pvcCount: 4,
  storageGb: 80,
} as const;

export interface RuntimeQuotaRequest {
  vcpu: number;
  memoryMb: number;
  pvcCount: number;
  storageGb: number;
  includeStorage: boolean;
}

export interface RuntimeQuotaProblem {
  reason:
    | "org_vcpu_quota_exhausted"
    | "org_memory_quota_exhausted"
    | "org_pvc_quota_exhausted"
    | "org_storage_quota_exhausted"
    | "team_vcpu_quota_exhausted"
    | "team_memory_quota_exhausted"
    | "team_pvc_quota_exhausted"
    | "team_storage_quota_exhausted";
  message: string;
  details: Record<string, unknown>;
}

interface RuntimeQuotaRow {
  vcpu: number | string | null;
  memory_mb: number | string | null;
  pvc_count: number | string | null;
  storage_gb: number | string | null;
}

function positiveLimit(value: number | string | null | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Parse Kubernetes-style CPU quantities into vCPU units (500m => 0.5). */
export function parseCpu(value: string): number {
  const text = value.trim();
  const millis = /^([0-9]+(?:\.[0-9]+)?)m$/.exec(text);
  if (millis) return Number(millis[1]) / 1000;
  const parsed = Number(text);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

/** Parse the memory/storage units accepted by the workspace API into whole MiB/GiB. */
export function parseQuantity(value: string): { bytes: number; gib: number; mib: number } {
  const match = /^([0-9]+(?:\.[0-9]+)?)(Ki|Mi|Gi|Ti|K|M|G|T)?$/.exec(value.trim());
  if (!match) return { bytes: 0, gib: 0, mib: 0 };
  const amount = Number(match[1]);
  const suffix = match[2] ?? "B";
  const multipliers: Record<string, number> = {
    B: 1,
    K: 1_000,
    M: 1_000_000,
    G: 1_000_000_000,
    T: 1_000_000_000_000,
    Ki: 1024,
    Mi: 1024 ** 2,
    Gi: 1024 ** 3,
    Ti: 1024 ** 4,
  };
  const bytes = amount * (multipliers[suffix] ?? 0);
  return { bytes, gib: bytes / 1024 ** 3, mib: bytes / 1024 ** 2 };
}

function quotaProblem(
  scope: "org" | "team",
  resource: "vcpu" | "memory" | "pvc" | "storage",
  used: number,
  requested: number,
  limit: number,
): RuntimeQuotaProblem {
  return {
    reason: `${scope}_${resource}_quota_exhausted`,
    message: `${scope} ${resource} quota would be exceeded`,
    details: {
      reason: `${scope}_${resource}_quota_exhausted`,
      scope,
      resource,
      used,
      requested,
      limit,
    },
  };
}

function checkLimit(
  scope: "org" | "team",
  limits: RuntimeQuotaRow | null,
  usage: { vcpu: number; memoryMb: number; pvcCount: number; storageGb: number },
  request: RuntimeQuotaRequest,
): RuntimeQuotaProblem | null {
  // TODO(P0-M4b2): replace these defaults with TeamQuota aggregation once the v3.1
  // release/deployment contract freezes per-team runtime allocations.
  const vcpuLimit = positiveLimit(limits?.vcpu, DEFAULT_RUNTIME_QUOTA.vcpu);
  const memoryLimit = positiveLimit(limits?.memory_mb, DEFAULT_RUNTIME_QUOTA.memoryMb);
  const pvcLimit = positiveLimit(limits?.pvc_count, DEFAULT_RUNTIME_QUOTA.pvcCount);
  const storageLimit = positiveLimit(limits?.storage_gb, DEFAULT_RUNTIME_QUOTA.storageGb);

  if (usage.vcpu + request.vcpu > vcpuLimit) {
    return quotaProblem(scope, "vcpu", usage.vcpu, request.vcpu, vcpuLimit);
  }
  if (usage.memoryMb + request.memoryMb > memoryLimit) {
    return quotaProblem(scope, "memory", usage.memoryMb, request.memoryMb, memoryLimit);
  }
  if (request.includeStorage && usage.pvcCount + request.pvcCount > pvcLimit) {
    return quotaProblem(scope, "pvc", usage.pvcCount, request.pvcCount, pvcLimit);
  }
  if (request.includeStorage && usage.storageGb + request.storageGb > storageLimit) {
    return quotaProblem(scope, "storage", usage.storageGb, request.storageGb, storageLimit);
  }
  return null;
}

interface RuntimeUsage {
  vcpu: number;
  memoryMb: number;
  pvcCount: number;
  storageGb: number;
}

async function runtimeUsage(db: DatabasePort, orgId: string, teamId: string | null): Promise<RuntimeUsage> {
  const teamFilter = teamId ? " AND team_id = ?" : "";
  const params: string[] = teamId ? [orgId, teamId] : [orgId];
  const usage = await db.get<{
    active_count: number | string | null;
    live_count: number | string | null;
    storage_bytes: number | string | null;
  }>(
    `SELECT
       COALESCE(SUM(CASE WHEN state IN ('provisioning','starting','ready','idle','stopping') THEN 1 ELSE 0 END), 0) AS active_count,
       COUNT(*) AS live_count,
       COALESCE(SUM(CASE
         WHEN pvc_size LIKE '%Ti' THEN CAST(REPLACE(pvc_size, 'Ti', '') AS REAL) * 1099511627776
         WHEN pvc_size LIKE '%Gi' THEN CAST(REPLACE(pvc_size, 'Gi', '') AS REAL) * 1073741824
         WHEN pvc_size LIKE '%Mi' THEN CAST(REPLACE(pvc_size, 'Mi', '') AS REAL) * 1048576
         ELSE 0 END), 0) AS storage_bytes
     FROM workspaces
     WHERE org_id = ? AND deleted_at IS NULL${teamFilter}`,
    params,
  );
  return {
    vcpu: Number(usage?.active_count ?? 0) * 4,
    memoryMb: Number(usage?.active_count ?? 0) * 8 * 1024,
    pvcCount: Number(usage?.live_count ?? 0),
    storageGb: Number(usage?.storage_bytes ?? 0) / 1024 ** 3,
  };
}

/**
 * Enforce both org and team runtime limits. The stricter limit wins because both checks run.
 * Storage/PVC limits apply only to creation; starting a stopped workspace does not allocate a PVC.
 * Team limits use only workspaces attributed to that team; org limits aggregate every tenant workspace.
 */
export async function checkRuntimeQuota(
  db: DatabasePort,
  input: {
    orgId: string;
    teamId: string | null;
    request: RuntimeQuotaRequest;
  },
): Promise<RuntimeQuotaProblem | null> {
  const orgUsage = await runtimeUsage(db, input.orgId, null);
  const orgQuota = await db.get<RuntimeQuotaRow>(
    "SELECT vcpu, memory_mb, pvc_count, storage_gb FROM org_quotas WHERE org_id = ?",
    [input.orgId],
  );
  const orgProblem = checkLimit("org", orgQuota, orgUsage, input.request);
  if (orgProblem) return orgProblem;

  if (!input.teamId) return null;
  const teamUsage = await runtimeUsage(db, input.orgId, input.teamId);
  const teamQuota = await db.get<RuntimeQuotaRow>(
    "SELECT vcpu, memory_mb, pvc_count, storage_gb FROM team_quotas WHERE org_id = ? AND team_id = ?",
    [input.orgId, input.teamId],
  );
  return checkLimit("team", teamQuota, teamUsage, input.request);
}