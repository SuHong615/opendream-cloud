// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { Env } from "../env";
import type { Principal } from "../types";
import type { DatabasePort } from "../db/port";
import type { WorkspaceState } from "../lib/constants";
import { ApiError, conflict, notFound } from "../lib/errors";
import { randomId, sha256Hex } from "../lib/crypto";
import { iso, parseJson } from "../lib/http";
import { resolvePolicy, listEnabledModels } from "./policy";
import { canonicalRole, type TenantRole } from "../lib/permissions";

export interface WorkspaceRow {
  id: string;
  org_id: string;
  owner_user_id: string;
  team_id: string | null;
  display_name: string;
  slug: string;
  state: WorkspaceState;
  state_reason: string | null;
  host: string;
  image: string;
  image_digest: string;
  cpu_request: string;
  mem_request: string;
  pvc_size: string;
  pvc_name: string | null;
  config_revision: number;
  model_default: string | null;
  last_activity_at: number | null;
  idle_since: number | null;
  destroy_requested_at: number | null;
  destroy_scheduled_at: number | null;
  deleted_at: number | null;
  snapshot_id: string | null;
  snapshot_confirmed: boolean | number;
  version: number;
  created_at: number;
  updated_at: number;
}

const ALLOWED: Record<WorkspaceState, WorkspaceState[]> = {
  provisioning: ["starting", "error"],
  starting: ["ready", "error"],
  ready: ["idle", "stopping", "deleting", "error"],
  idle: ["ready", "stopping", "deleting", "error"],
  stopping: ["stopped", "error"],
  stopped: ["starting", "deleting"],
  error: ["starting", "deleting"],
  deleting: ["deleted"],
  deleted: [],
};

export function canTransition(from: WorkspaceState, to: WorkspaceState): boolean {
  return ALLOWED[from]?.includes(to) ?? false;
}

export async function findWorkspace(db: DatabasePort, id: string): Promise<WorkspaceRow | undefined> {
  return (await db.get<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ? AND deleted_at IS NULL", [id])) ?? undefined;
}

export async function findWorkspaceInOrg(
  db: DatabasePort,
  id: string,
  orgId: string,
): Promise<WorkspaceRow | undefined> {
  return (
    (await db.get<WorkspaceRow>(
      "SELECT * FROM workspaces WHERE id = ? AND org_id = ? AND deleted_at IS NULL",
      [id, orgId],
    )) ?? undefined
  );
}

export async function updateWorkspaceSettings(
  db: DatabasePort,
  id: string,
  input: { displayName?: string | null; modelDefault?: string | null },
): Promise<WorkspaceRow> {
  const now = Date.now();
  const result = await db.run(
    `UPDATE workspaces
        SET display_name = COALESCE(?, display_name),
            model_default = COALESCE(?, model_default),
            updated_at = ?,
            version = version + 1
      WHERE id = ? AND deleted_at IS NULL`,
    [input.displayName ?? null, input.modelDefault ?? null, now, id],
  );
  if (result.changes !== 1) throw notFound("workspace not found", "workspace_not_found");
  const row = await findWorkspace(db, id);
  if (!row) throw notFound("workspace not found", "workspace_not_found");
  return row;
}

export async function requestWorkspaceDestroy(
  db: DatabasePort,
  workspace: WorkspaceRow,
  actorId: string,
  scheduledAt: number,
  keepSnapshot = true,
  now = Date.now(),
): Promise<string> {
  const snapshotId = workspace.snapshot_id ?? `snap-${workspace.id}`;
  await db.transaction(async (tx) => {
    const result = await tx.run(
      `UPDATE workspaces
          SET destroy_requested_at = COALESCE(destroy_requested_at, ?),
              destroy_scheduled_at = ?, snapshot_id = ?, snapshot_confirmed = FALSE,
              updated_at = ?, version = version + 1
        WHERE id = ? AND org_id = ? AND deleted_at IS NULL`,
      [now, scheduledAt, keepSnapshot ? snapshotId : null, now, workspace.id, workspace.org_id],
    );
    if (result.changes !== 1) throw notFound("workspace not found", "workspace_not_found");
    await tx.run(
      `INSERT INTO workspace_events
        (id, org_id, workspace_id, type, from_state, to_state, actor_type, actor_id, metadata, created_at)
       VALUES (?, ?, ?, 'destroy_requested', ?, ?, 'user', ?, ?, ?)`,
      [
        randomId(),
        workspace.org_id,
        workspace.id,
        workspace.state,
        workspace.state,
        actorId,
        JSON.stringify({ scheduled_at: scheduledAt, snapshot_id: keepSnapshot ? snapshotId : null, keep_snapshot: keepSnapshot }),
        now,
      ],
    );
  });
  return snapshotId;
}
export async function cancelWorkspaceDestroy(
  db: DatabasePort,
  workspace: WorkspaceRow,
  actorId: string,
  now = Date.now(),
): Promise<void> {
  await db.transaction(async (tx) => {
    const result = await tx.run(
      `UPDATE workspaces
          SET destroy_requested_at = NULL, destroy_scheduled_at = NULL,
              snapshot_id = NULL, snapshot_confirmed = FALSE,
              updated_at = ?, version = version + 1
        WHERE id = ? AND org_id = ? AND deleted_at IS NULL`,
      [now, workspace.id, workspace.org_id],
    );
    if (result.changes !== 1) throw notFound("workspace not found", "workspace_not_found");
    await tx.run(
      `INSERT INTO workspace_events
        (id, org_id, workspace_id, type, actor_type, actor_id, metadata, created_at)
       VALUES (?, ?, ?, 'destroy_canceled', 'user', ?, '{}', ?)`,
      [randomId(), workspace.org_id, workspace.id, actorId, now],
    );
  });
}

/** Record that the operator snapshot completed before the PVC may be deleted. */
export async function confirmWorkspaceSnapshot(
  db: DatabasePort,
  workspaceId: string,
  snapshotId: string,
  now = Date.now(),
): Promise<void> {
  await db.transaction(async (tx) => {
    const result = await tx.run(
      `UPDATE workspaces
          SET snapshot_confirmed = TRUE, updated_at = ?, version = version + 1
        WHERE id = ? AND snapshot_id = ? AND deleted_at IS NULL`,
      [now, workspaceId, snapshotId],
    );
    if (result.changes !== 1) throw conflict("workspace snapshot request changed", "workspace_not_ready");
    const row = await tx.get<{ org_id: string }>("SELECT org_id FROM workspaces WHERE id = ?", [workspaceId]);
    if (!row) throw notFound("workspace not found", "workspace_not_found");
    await tx.run(
      `INSERT INTO workspace_events
        (id, org_id, workspace_id, type, from_state, to_state, actor_type, metadata, created_at)
       VALUES (?, ?, ?, 'snapshot_confirmed', 'deleting', 'deleting', 'system', ?, ?)`,
      [randomId(), row.org_id, workspaceId, JSON.stringify({ snapshot_id: snapshotId }), now],
    );
  });
}

/** Move a stopped/error workspace to starting. The caller performs entitlement and quota gates first. */
export async function startWorkspace(
  db: DatabasePort,
  workspace: WorkspaceRow,
  actorId: string,
): Promise<WorkspaceRow> {
  return transition(db, workspace.id, ["stopped", "error"], "starting", {
    actorType: "user",
    actorId,
    type: workspace.state === "error" ? "retried" : "started",
  });
}

/** Move a ready/idle workspace to stopping while retaining its PVC. */
export async function stopWorkspace(
  db: DatabasePort,
  workspace: WorkspaceRow,
  actorId: string,
): Promise<WorkspaceRow> {
  return transition(db, workspace.id, ["ready", "idle"], "stopping", {
    actorType: "user",
    actorId,
    type: "stop_requested",
  });
}

/** Refresh inactivity markers without changing the lifecycle state. */
export async function markWorkspaceActivity(db: DatabasePort, workspaceId: string, now = Date.now()): Promise<void> {
  await db.run(
    `UPDATE workspaces
        SET last_activity_at = ?, idle_since = ?, updated_at = ?, version = version + 1
      WHERE id = ? AND state IN ('ready','idle') AND deleted_at IS NULL`,
    [now, now, now, workspaceId],
  );
}

export async function workspaceHasAlwaysOnEntitlement(db: DatabasePort, workspace: WorkspaceRow): Promise<boolean> {
  const row = await db.get<{ always_on: boolean | number }>(
    `SELECT always_on FROM workspace_entitlements
      WHERE org_id = ? AND user_id = ? AND team_id = ? AND state = 'active'
      ORDER BY created_at DESC LIMIT 1`,
    [workspace.org_id, workspace.owner_user_id, workspace.team_id],
  );
  return row?.always_on === true || Number(row?.always_on ?? 0) === 1;
}

/** Ready/idle rows whose last activity predates the cutoff. Always-on filtering happens in the sweeper. */
export async function listIdleWorkspaceCandidates(db: DatabasePort, cutoff: number): Promise<WorkspaceRow[]> {
  return db.all<WorkspaceRow>(
    `SELECT * FROM workspaces
      WHERE deleted_at IS NULL AND state IN ('ready','idle')
        AND COALESCE(idle_since, last_activity_at, updated_at) <= ?
      ORDER BY COALESCE(idle_since, last_activity_at, updated_at) ASC`,
    [cutoff],
  );
}
export async function requireOwnedWorkspace(db: DatabasePort, principal: Principal, id: string): Promise<WorkspaceRow> {
  const workspace = await findWorkspace(db, id);
  if (!workspace || workspace.org_id !== principal.orgId) {
    throw notFound("Workspace not found", "workspace_not_found");
  }
  if (workspace.owner_user_id !== principal.userId) {
    // 閸氬奔绔寸粔鐔稿煕娴ｅ棔绗夐弰?owner閿涙矮绗夐弳鎾苟鐎涙ê婀幀褝绱濈紒鐔剁 404
    throw notFound("Workspace not found", "workspace_not_found");
  }
  return workspace;
}

export async function transition(
  db: DatabasePort,
  id: string,
  fromStates: WorkspaceState[],
  to: WorkspaceState,
  meta: { actorType?: string; actorId?: string; reason?: string; message?: string; type?: string } = {},
): Promise<WorkspaceRow> {
  const current = await findWorkspace(db, id);
  if (!current) throw notFound("Workspace not found", "workspace_not_found");
  if (!fromStates.includes(current.state)) {
    throw conflict(`Cannot transition ${current.state} -> ${to}`, "workspace_not_ready");
  }
  if (!canTransition(current.state, to)) {
    throw conflict(`Illegal transition ${current.state} -> ${to}`, "workspace_not_ready");
  }
  const now = Date.now();
  await db.transaction(async (tx) => {
    const result =
      to === "deleted"
        ? await tx.run("UPDATE workspaces SET state = ?, state_reason = ?, deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ? AND state = ?", [to, meta.reason ?? null, now, now, id, current.state])
        : await tx.run("UPDATE workspaces SET state = ?, state_reason = ?, updated_at = ?, version = version + 1 WHERE id = ? AND state = ?", [to, meta.reason ?? null, now, id, current.state]);
    if (result.changes !== 1) throw conflict("Concurrent state transition", "workspace_not_ready");
    if (to === "ready") {
      await tx.run(
        "UPDATE workspaces SET idle_since = ?, last_activity_at = COALESCE(last_activity_at, ?) WHERE id = ?",
        [now, now, id],
      );
    } else {
      await tx.run("UPDATE workspaces SET idle_since = NULL WHERE id = ?", [id]);
    }
    const eventType =
      meta.type ?? (
        to === "ready"
          ? (current.state === "stopped" ? "started" : "provisioned")
          : to === "starting"
            ? (current.state === "error" ? "retried" : "started")
            : to === "stopped"
              ? "stopped"
              : to === "deleted"
                ? "destroyed"
                : "state_changed"
      );
    await tx.run(
      `INSERT INTO workspace_events (id, org_id, workspace_id, type, from_state, to_state, reason, message, actor_type, actor_id, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?)`,
      [randomId(), current.org_id, id, eventType, current.state, to, meta.reason ?? null, meta.message ?? null, meta.actorType ?? "system", meta.actorId ?? null, now],
    );
  });
  // Deleted rows intentionally fall outside findWorkspace(), but transition callers still need
  // the terminal row so provisioner hooks can write the destroyed audit after the state commit.
  const updated = await db.get<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", [id]);
  if (!updated) throw notFound("Workspace not found", "workspace_not_found");
  return updated;
}

export async function listWorkspacesForPrincipal(
  db: DatabasePort,
  principal: Principal,
): Promise<WorkspaceRow[]> {
  const role = canonicalRole(principal.role) ?? "viewer";
  if (role === "org_admin" || role === "auditor") {
    return db.all<WorkspaceRow>(
      "SELECT * FROM workspaces WHERE org_id = ? AND deleted_at IS NULL ORDER BY created_at DESC",
      [principal.orgId],
    );
  }
  if (role === "team_admin" || role === "operator") {
    return db.all<WorkspaceRow>(
      `SELECT DISTINCT w.* FROM workspaces w
        JOIN team_members tm ON tm.org_id = w.org_id AND tm.team_id = w.team_id
       WHERE w.org_id = ? AND tm.user_id = ? AND w.deleted_at IS NULL
       ORDER BY w.created_at DESC`,
      [principal.orgId, principal.userId],
    );
  }
  return db.all<WorkspaceRow>(
    "SELECT * FROM workspaces WHERE org_id = ? AND owner_user_id = ? AND deleted_at IS NULL ORDER BY created_at DESC",
    [principal.orgId, principal.userId],
  );
}

/** Resolve and validate team attribution for a new workspace or usage record. */
export async function resolveAttributedTeamId(
  db: DatabasePort,
  input: { orgId: string; userId: string; requestedTeamId?: string | null },
): Promise<{ teamId: string; unattributed: boolean }> {
  if (input.requestedTeamId) {
    const member = await db.get<{ team_id: string }>(
      "SELECT team_id FROM team_members WHERE org_id = ? AND team_id = ? AND user_id = ?",
      [input.orgId, input.requestedTeamId, input.userId],
    );
    if (!member) throw new ApiError({ code: "forbidden", status: 403, message: "caller is not a member of the requested team" });
    return { teamId: member.team_id, unattributed: false };
  }
  const team = await db.get<{ id: string }>(
    `SELECT t.id FROM teams t
       JOIN team_members tm ON tm.team_id = t.id AND tm.org_id = t.org_id
      WHERE t.org_id = ? AND tm.user_id = ?
      ORDER BY t.is_default DESC, t.created_at ASC LIMIT 1`,
    [input.orgId, input.userId],
  );
  if (!team) throw new ApiError({ code: "conflict", status: 409, message: "workspace and usage records require a team" });
  return { teamId: team.id, unattributed: false };
}

export async function insertWorkspaceRow(
  db: DatabasePort,
  input: {
    id: string;
    orgId: string;
    ownerUserId: string;
    teamId: string;
    displayName: string;
    host: string;
    modelDefault?: string | undefined;
    storageSize?: string | undefined;
    now: number;
  },
): Promise<void> {
  const image = "registry.opencode.local/opencode-workspace";
  const imageDigest = "sha256:dev-mock";
  await db.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO workspaces (id, org_id, team_id, owner_user_id, display_name, slug, state, host, image, image_digest,
        cpu_request, mem_request, pvc_size, pvc_name, config_revision, model_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'provisioning', ?, ?, ?, '4', '8Gi', ?, ?, 1, ?, ?, ?)`,
      [
        input.id,
        input.orgId,
        input.teamId,
        input.ownerUserId,
        input.displayName,
        input.id.slice(0, 8),
        input.host,
        image,
        imageDigest,
        input.storageSize ?? "20Gi",
        `ws-${input.id}`,
        input.modelDefault ?? null,
        input.now,
        input.now,
      ],
    );
    await tx.run(
      `INSERT INTO workspace_events (id, org_id, workspace_id, type, to_state, actor_type, actor_id, metadata, created_at)
       VALUES (?, ?, ?, 'state_changed', 'provisioning', 'user', ?, '{}', ?)`,
      [randomId(), input.orgId, input.id, input.ownerUserId, input.now],
    );
  });
}

export async function isWorkspaceTeamMember(
  db: DatabasePort,
  workspace: WorkspaceRow,
  userId: string,
): Promise<boolean> {
  if (!workspace.team_id) return false;
  return (
    (await db.get<{ id: string }>(
      "SELECT id FROM team_members WHERE org_id = ? AND team_id = ? AND user_id = ?",
      [workspace.org_id, workspace.team_id, userId],
    )) !== null
  );
}

export function serializeWorkspace(env: Env, workspace: WorkspaceRow) {
  return {
    id: workspace.id,
    org_id: workspace.org_id,
    owner_user_id: workspace.owner_user_id,
    team_id: workspace.team_id,
    display_name: workspace.display_name,
    slug: workspace.slug,
    state: workspace.state,
    stage: stageOf(workspace.state),
    state_reason: workspace.state_reason,
    host: workspace.host,
    url: `https://${workspace.host}/`,
    resources: { cpu: workspace.cpu_request, memory: workspace.mem_request },
    storage: { size: workspace.pvc_size, retain: true },
    image: workspace.image,
    image_digest: workspace.image_digest,
    model_default: workspace.model_default,
    config_revision: workspace.config_revision,
    last_active_at: iso(workspace.last_activity_at),
    last_activity_at: iso(workspace.last_activity_at),
    idle_since: iso(workspace.idle_since),
    destroy_scheduled_at: iso(workspace.destroy_scheduled_at),
    error: workspace.state === "error" ? { code: workspace.state_reason ?? "internal", message: "workspace failed", retryable: true } : null,
    created_at: new Date(workspace.created_at).toISOString(),
    updated_at: new Date(workspace.updated_at).toISOString(),
    env_base: env.PUBLIC_BASE_URL,
  };
}

/** G2-WC-03閿涙碍甯堕崚璺哄酱闂冭埖顔岄敍鍫ｇ箻鎼达附娼悽顭掔礆閿涘瞼鏁?9 閹焦妲х亸鍕┾偓?*/
function stageOf(
  state: WorkspaceState,
): "provisioning" | "starting" | "ready" | "stopped" | "deleting" | "deleted" | "error" {
  switch (state) {
    case "provisioning":
      return "provisioning";
    case "starting":
      return "starting";
    case "ready":
    case "idle":
      return "ready";
    case "stopping":
    case "stopped":
      return "stopped";
    case "deleting":
      return "deleting";
    case "deleted":
      return "deleted";
    case "error":
      return "error";
    default:
      return "provisioning";
  }
}

/** Auditors receive metadata only: no host, URL, runtime configuration, or resource details. */
export function serializeWorkspaceForRole(env: Env, workspace: WorkspaceRow, role: TenantRole) {
  const full = serializeWorkspace(env, workspace);
  if (role !== "auditor") return full;
  return {
    id: full.id,
    org_id: full.org_id,
    owner_user_id: full.owner_user_id,
    team_id: full.team_id,
    display_name: full.display_name,
    state: full.state,
    stage: full.stage,
    state_reason: full.state_reason,
    created_at: full.created_at,
    updated_at: full.updated_at,
    last_active_at: full.last_active_at,
    last_activity_at: full.last_activity_at,
  };
}

export async function createMockVirtualKey(db: DatabasePort, workspaceId: string, orgId: string, principal: Principal): Promise<void> {
  const resolved = await resolvePolicy(db, principal);
  const alias = `oc-ws-${workspaceId.slice(0, 8)}`;
  const mockKey = `sk-dev-${randomId().replace(/-/g, "").slice(0, 24)}`;
  const aliases = (await listEnabledModels(db, orgId))
    .filter((m) => resolved.allowedModelIds.has(m.id))
    .map((m) => m.litellm_alias);
  await db.run(
    `INSERT INTO litellm_keys (id, org_id, workspace_id, key_fingerprint, key_alias, budget_usd, rpm_limit, tpm_limit, models, status, created_at)
     VALUES (?, ?, ?, ?, ?, 20, 60, 200000, ?, 'active', ?)`,
    [randomId(), orgId, workspaceId, sha256Hex(mockKey).slice(0, 16), alias, JSON.stringify(aliases), Date.now()],
  );
}

export interface CreateWorkspaceInput {
  display_name: string;
  team_id?: string | undefined;
  model_default?: string | undefined;
  storage_size?: string | undefined;
}

export async function ensureOwnedWorkspace(db: DatabasePort, principal: Principal): Promise<WorkspaceRow | undefined> {
  return (await db.get<WorkspaceRow>("SELECT * FROM workspaces WHERE org_id = ? AND owner_user_id = ? AND deleted_at IS NULL", [principal.orgId, principal.userId])) ?? undefined;
}

export async function workspaceMaxReached(db: DatabasePort, principal: Principal): Promise<boolean> {
  const row = await db.get<{ count: number }>("SELECT COUNT(*) AS count FROM workspaces WHERE org_id = ? AND owner_user_id = ? AND deleted_at IS NULL", [principal.orgId, principal.userId]);
  return (row?.count ?? 0) >= 1;
}

export async function workspaceEvents(db: DatabasePort, workspaceId: string, limit = 100) {
  const events = await db.all<{
    id: string;
    org_id: string;
    workspace_id: string;
    seq: number;
    type: string;
    from_state: string | null;
    to_state: string | null;
    reason: string | null;
    message: string | null;
    actor_type: string;
    actor_id: string | null;
    metadata: string | null;
    created_at: number;
  }>("SELECT * FROM workspace_events WHERE workspace_id = ? ORDER BY seq DESC LIMIT ?", [workspaceId, limit]);  return events.map((event) => ({
    id: event.id,
    workspace_id: event.workspace_id,
    seq: event.seq,
    type: event.type,
    from_state: event.from_state,
    to_state: event.to_state,
    reason: event.reason,
    message: event.message,
    actor_type: event.actor_type,
    actor_id: event.actor_id,
    metadata: parseJson<Record<string, unknown>>(event.metadata, {}),
    created_at: new Date(event.created_at).toISOString(),
  }));
}

