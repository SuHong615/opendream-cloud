// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import type { DatabasePort } from "../db/port";
import { randomId } from "../lib/crypto";
import { enqueueOutboxOn } from "../services/outbox";

export type DeploymentStatus =
  | "queued"
  | "provisioning"
  | "deploying"
  | "running"
  | "degraded"
  | "stopped"
  | "failed"
  | "deleted";

export interface DeploymentRow {
  id: string;
  org_id: string;
  team_id: string;
  app_id: string;
  release_id: string;
  runtime_profile_id: string;
  mode: "shared" | "dedicated";
  status: DeploymentStatus;
  url: string | null;
  access_ticket: string | null;
  quota: unknown;
  retention_policy: unknown;
  idempotency_key: string | null;
  idempotency_hash: string | null;
  failure_reason: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface DeploymentWithNames extends DeploymentRow {
  app_name: string;
  release_version: number;
  runtime_profile_name: string;
}

export class DeploymentIdempotencyConflictError extends Error {
  readonly code = "idempotency_conflict";
}

export interface DeploymentEventRow {
  id: string;
  org_id: string;
  deployment_id: string;
  seq: number;
  from_status: DeploymentStatus | null;
  to_status: DeploymentStatus;
  reason: string | null;
  actor_id: string | null;
  metadata: unknown;
  created_at: number;
}

const SELECT_WITH_NAMES = `
  SELECT d.*, a.name AS app_name, r.version AS release_version, rp.name AS runtime_profile_name
    FROM deployments d
    JOIN applications a ON a.id = d.app_id AND a.org_id = d.org_id
    JOIN releases r ON r.id = d.release_id AND r.org_id = d.org_id
    JOIN runtime_profiles rp ON rp.id = d.runtime_profile_id
`;

export async function findDeployment(ctx: AppContext, orgId: string, id: string): Promise<DeploymentWithNames | null> {
  return ctx.dbPort.get<DeploymentWithNames>(`${SELECT_WITH_NAMES} WHERE d.org_id = ? AND d.id = ?`, [orgId, id]);
}

export async function findDeploymentByIdempotency(
  ctx: AppContext,
  orgId: string,
  appId: string,
  key: string,
): Promise<DeploymentWithNames | null> {
  return ctx.dbPort.get<DeploymentWithNames>(
    `${SELECT_WITH_NAMES} WHERE d.org_id = ? AND d.app_id = ? AND d.idempotency_key = ?`,
    [orgId, appId, key],
  );
}

export async function listDeployments(
  ctx: AppContext,
  input: {
    orgId: string;
    status?: DeploymentStatus;
    appId?: string;
    teamId?: string;
    teamIds?: string[];
    offset: number;
    limit: number;
  },
): Promise<{ rows: DeploymentWithNames[]; nextOffset: number | null }> {
  const where = ["d.org_id = ?"];
  const params: unknown[] = [input.orgId];
  if (input.status) {
    where.push("d.status = ?");
    params.push(input.status);
  }
  if (input.appId) {
    where.push("d.app_id = ?");
    params.push(input.appId);
  }
  if (input.teamId) {
    where.push("d.team_id = ?");
    params.push(input.teamId);
  }
  if (input.teamIds) {
    if (input.teamIds.length === 0) return { rows: [], nextOffset: null };
    where.push(`d.team_id IN (${input.teamIds.map(() => "?").join(",")})`);
    params.push(...input.teamIds);
  }
  params.push(input.limit + 1, input.offset);
  const rows = await ctx.dbPort.all<DeploymentWithNames>(
    `${SELECT_WITH_NAMES} WHERE ${where.join(" AND ")}
      ORDER BY d.created_at DESC, d.id DESC LIMIT ? OFFSET ?`,
    params,
  );
  const more = rows.length > input.limit;
  return { rows: more ? rows.slice(0, input.limit) : rows, nextOffset: more ? input.offset + input.limit : null };
}

async function appendEvent(
  tx: DatabasePort,
  input: {
    orgId: string;
    deploymentId: string;
    fromStatus: DeploymentStatus | null;
    toStatus: DeploymentStatus;
    reason: string | null;
    actorId: string | null;
    metadata: Record<string, unknown>;
    requestId: string | null;
    now: number;
  },
): Promise<void> {
  const row = await tx.get<{ seq: number | null }>(
    "SELECT MAX(seq) AS seq FROM deployment_events WHERE org_id = ? AND deployment_id = ?",
    [input.orgId, input.deploymentId],
  );
  await tx.run(
    `INSERT INTO deployment_events
      (id, org_id, deployment_id, seq, from_status, to_status, reason, actor_id, metadata, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      randomId(),
      input.orgId,
      input.deploymentId,
      Number(row?.seq ?? 0) + 1,
      input.fromStatus,
      input.toStatus,
      input.reason,
      input.actorId,
      JSON.stringify({ ...input.metadata, request_id: input.requestId }),
      input.now,
    ],
  );
}

export async function insertDeployment(
  ctx: AppContext,
  input: {
    orgId: string;
    teamId: string;
    appId: string;
    releaseId: string;
    runtimeProfileId: string;
    mode: "shared" | "dedicated";
    quota: unknown;
    retentionPolicy: unknown;
    idempotencyKey: string;
    idempotencyHash: string;
    actorId: string;
    reason?: string;
    metadata?: Record<string, unknown>;
    requestId: string;
    now: number;
  },
): Promise<DeploymentWithNames> {
  const id = randomId();
  try {
    await ctx.dbPort.withTenant(
      input.orgId,
      async (tx) => {
        await tx.run(
          `INSERT INTO deployments
            (id, org_id, team_id, app_id, release_id, runtime_profile_id, mode, status,
             quota, retention_policy, idempotency_key, idempotency_hash, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            input.orgId,
            input.teamId,
            input.appId,
            input.releaseId,
            input.runtimeProfileId,
            input.mode,
            JSON.stringify(input.quota),
            JSON.stringify(input.retentionPolicy),
            input.idempotencyKey,
            input.idempotencyHash,
            input.actorId,
            input.now,
            input.now,
          ],
        );
        await appendEvent(tx, {
          orgId: input.orgId,
          deploymentId: id,
          fromStatus: null,
          toStatus: "queued",
          reason: input.reason ?? "created",
          actorId: input.actorId,
          metadata: input.metadata ?? {},
          requestId: input.requestId,
          now: input.now,
        });
        await enqueueOutboxOn(
          tx,
          "deployment.created",
          {
            deployment_id: id,
            app_id: input.appId,
            release_id: input.releaseId,
            runtime_profile_id: input.runtimeProfileId,
            mode: input.mode,
            request_id: input.requestId,
          },
          input.orgId,
        );
      },
      { userId: input.actorId },
    );
  } catch (error) {
    const concurrent = await findDeploymentByIdempotency(ctx, input.orgId, input.appId, input.idempotencyKey);
    if (concurrent) {
      if (concurrent.idempotency_hash !== input.idempotencyHash) {
        throw new DeploymentIdempotencyConflictError("idempotency key reused with a different deployment payload");
      }
      return concurrent;
    }
    throw error;
  }
  const row = await findDeployment(ctx, input.orgId, id);
  if (!row) throw new Error("deployment insert failed");
  return row;
}

const FORWARD_TRANSITIONS: Record<DeploymentStatus, DeploymentStatus[]> = {
  queued: ["provisioning", "stopped", "failed"],
  provisioning: ["deploying", "stopped", "failed"],
  deploying: ["running", "degraded", "stopped", "failed"],
  running: ["degraded", "stopped", "failed"],
  degraded: ["running", "stopped", "failed"],
  stopped: ["deleted"],
  failed: ["deleted"],
  deleted: [],
};

export async function transitionDeployment(
  ctx: AppContext,
  input: {
    orgId: string;
    deploymentId: string;
    to: DeploymentStatus;
    actorId: string;
    reason: string | null;
    metadata?: Record<string, unknown>;
    allowIdempotent?: boolean;
    requestId: string;
    now: number;
  },
): Promise<{ row: DeploymentWithNames; changed: boolean; previous: DeploymentStatus } | null> {
  return ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      const current = await tx.get<DeploymentRow>(
        "SELECT * FROM deployments WHERE org_id = ? AND id = ?",
        [input.orgId, input.deploymentId],
      );
      if (!current) return null;
      if (current.status === input.to) {
        if (input.allowIdempotent) return { row: (await findDeployment(ctx, input.orgId, input.deploymentId))!, changed: false, previous: current.status };
        return null;
      }
      if (!FORWARD_TRANSITIONS[current.status].includes(input.to)) return null;
      const result = await tx.run(
        `UPDATE deployments
            SET status = ?, failure_reason = ?, url = COALESCE(?, url), updated_at = ?,
                deleted_at = CASE WHEN ? = 'deleted' THEN ? ELSE deleted_at END
          WHERE org_id = ? AND id = ? AND status = ?`,
        [
          input.to,
          input.to === "failed" ? (input.reason ?? "deployment_failed") : null,
          typeof input.metadata?.url === "string" ? input.metadata.url : null,
          input.now,
          input.to,
          input.now,
          input.orgId,
          input.deploymentId,
          current.status,
        ],
      );
      if (result.changes !== 1) return null;
      await appendEvent(tx, {
        orgId: input.orgId,
        deploymentId: input.deploymentId,
        fromStatus: current.status,
        toStatus: input.to,
        reason: input.reason,
        actorId: input.actorId,
        metadata: input.metadata ?? {},
        requestId: input.requestId,
        now: input.now,
      });
      return {
        row: (await findDeployment(ctx, input.orgId, input.deploymentId))!,
        changed: true,
        previous: current.status,
      };
    },
    { userId: input.actorId },
  );
}

const DEFAULT_DEPLOYMENT_QUOTA = 20;

export async function deploymentQuota(
  ctx: AppContext,
  orgId: string,
  teamId: string,
  excludeDeploymentId?: string,
): Promise<{ teamUsed: number; orgUsed: number; teamLimit: number; orgLimit: number }> {
  const teamQuota = await ctx.dbPort.get<{ deployments: number | string }>(
    "SELECT deployments FROM team_quotas WHERE org_id = ? AND team_id = ?",
    [orgId, teamId],
  );
  const orgQuota = await ctx.dbPort.get<{ deployments: number | string }>(
    "SELECT deployments FROM org_quotas WHERE org_id = ?",
    [orgId],
  );
  const exclude = excludeDeploymentId ? " AND id <> ?" : "";
  const teamParams = excludeDeploymentId ? [orgId, teamId, excludeDeploymentId] : [orgId, teamId];
  const orgParams = excludeDeploymentId ? [orgId, excludeDeploymentId] : [orgId];
  const [team, org] = await Promise.all([
    ctx.dbPort.get<{ c: number | string }>(
      "SELECT COUNT(*) AS c FROM deployments WHERE org_id = ? AND team_id = ? AND status NOT IN ('stopped','failed','deleted')" + exclude,
      teamParams,
    ),
    ctx.dbPort.get<{ c: number | string }>(
      "SELECT COUNT(*) AS c FROM deployments WHERE org_id = ? AND status NOT IN ('stopped','failed','deleted')" + exclude,
      orgParams,
    ),
  ]);
  // Quota rows are optional for legacy tenants; their database defaults are the effective limits.
  return {
    teamUsed: Number(team?.c ?? 0),
    orgUsed: Number(org?.c ?? 0),
    teamLimit: Number(teamQuota?.deployments ?? DEFAULT_DEPLOYMENT_QUOTA),
    orgLimit: Number(orgQuota?.deployments ?? DEFAULT_DEPLOYMENT_QUOTA),
  };
}

export async function listDeploymentEvents(
  ctx: AppContext,
  orgId: string,
  deploymentId: string,
  afterSeq: number,
  limit: number,
): Promise<{ rows: DeploymentEventRow[]; nextCursor: string | null }> {
  const rows = await ctx.dbPort.all<DeploymentEventRow>(
    `SELECT * FROM deployment_events
      WHERE org_id = ? AND deployment_id = ? AND seq > ?
      ORDER BY seq ASC LIMIT ?`,
    [orgId, deploymentId, afterSeq, limit + 1],
  );
  const more = rows.length > limit;
  const items = more ? rows.slice(0, limit) : rows;
  return { rows: items, nextCursor: more ? String(items[items.length - 1]!.seq) : null };
}


/**
 * Persist an observed runner access URL without changing deployment state.
 * Access-ticket lookups may learn the real entrypoint between lifecycle
 * transitions, so the URL must be durable for subsequent reads.
 */
export async function updateDeploymentURL(
  ctx: AppContext,
  input: { orgId: string; deploymentId: string; url: string; actorId?: string; now: number },
): Promise<boolean> {
  return ctx.dbPort.withTenant(
    input.orgId,
    async (tx) => {
      const result = await tx.run(
        `UPDATE deployments
            SET url = ?, updated_at = ?
          WHERE org_id = ? AND id = ? AND status <> 'deleted'`,
        [input.url, input.now, input.orgId, input.deploymentId],
      );
      return result.changes === 1;
    },
    { userId: input.actorId },
  );
}
