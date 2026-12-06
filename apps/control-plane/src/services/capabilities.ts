// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyRequest } from "fastify";
import type { AppContext } from "../context";
import type { DatabasePort } from "../db/port";
import type { Principal } from "../types";
import { conflict, notFound, badRequest } from "../lib/errors";
import { canonicalRole, staticPermissionsForRole } from "../lib/permissions";
import { randomId, sha256Hex } from "../lib/crypto";
import { auditFromRequest } from "./audit";
import { enqueueOutbox } from "./outbox";
import {
  isTeamAdmin,
  isTeamMember,
  listAdminTeamIds,
  listTeamIdsForUser,
  userBelongsToAnyTeam,
} from "../repositories/teams";
import {
  CAPABILITY_ACTIONS,
  countActiveGrantsForCapability,
  createCapabilityDb,
  getCapabilityDb,
  getCapabilityVersion,
  getCapabilityVersionDb,
  insertCapabilityGrant,
  insertCapabilityVersion,
  listActiveGrantsForCapability,
  listCapabilityVersions,
  nextCapabilityVersionNumber,
  parseJsonValue,
  repointActiveGrantsVersion,
  revokeAllGrantsForCapability,
  revokeCapabilityGrant,
  setCapabilityVersionStatus,
  updateCapabilityCatalog,
  type CapabilityAction,
  type CapabilityGrantRow,
  type CapabilityLifecycle,
  type CapabilityRow,
  type CapabilitySubjectType,
  type CapabilityVersionRow,
  type CapabilityVisibility,
} from "../repositories/capabilities";

/**
 * P0-M3 capability catalogue service: state machine, grants and the P1 change feed.
 *
 * Version state machine (illegal transitions are conflicts):
 *   draft --publish--> published --superseded--> rolled_back
 *   published/rolled_back --rollback--> NEW published version (numbers are monotonic)
 * Capability lifecycle: active -> deprecated -> offline; offline revokes every active grant.
 */

export function canonicalContentHash(content: unknown): string {
  return sha256Hex(stableStringify(content));
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
  }
  return JSON.stringify(String(value));
}

function nowIso(value: number | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

export function serializeCapabilityWithVersions(capability: CapabilityRow, versions: CapabilityVersionRow[]) {
  return {
    id: capability.id,
    org_id: capability.org_id,
    team_id: capability.team_id,
    key: capability.key,
    name: capability.name,
    description: capability.description,
    category: capability.category,
    type: capability.category,
    version: capability.version,
    current_version: capability.current_version,
    schema: parseJsonValue<Record<string, unknown> | null>(capability.schema, null),
    enabled: Boolean(capability.enabled),
    visibility: capability.visibility ?? "private",
    status: capability.status ?? "active",
    created_by: capability.created_by,
    published_at: nowIso(capability.published_at),
    created_at: nowIso(capability.created_at),
    updated_at: nowIso(capability.updated_at),
    versions: versions.map((row) => ({
      id: row.id,
      version: row.version,
      content_hash: row.content_hash,
      status: row.status,
      created_by: row.created_by,
      created_at: nowIso(row.created_at),
      published_at: nowIso(row.published_at),
    })),
  };
}

// ---------------------------------------------------------------------------
// Capability access (grants + visibility). Denials are 404 to avoid leaking
// the existence of another team's / tenant's capability.
// ---------------------------------------------------------------------------

export interface CapabilityAccessResult {
  allowed: boolean;
  via: "org_admin" | "grant" | "visibility" | "none";
}

function grantApplies(grant: CapabilityGrantRow, principal: Principal, teamIds: string[], now: number): boolean {
  if (grant.revoked_at !== null) return false;
  if (grant.expires_at !== null && grant.expires_at <= now) return false;
  switch (grant.subject_type) {
    case "user":
      return grant.subject_id === principal.userId;
    case "team":
      return grant.subject_id !== null && teamIds.includes(grant.subject_id);
    default:
      return false;
  }
}

export async function evaluateCapabilityAccess(
  ctx: AppContext,
  principal: Principal,
  capability: CapabilityRow,
  action: CapabilityAction,
): Promise<CapabilityAccessResult> {
  const role = canonicalRole(principal.role);
  if (role === "org_admin") return { allowed: true, via: "org_admin" };
  const roleVisible = staticPermissionsForRole(principal.role).includes("capability.read");
  const teamIds = await listTeamIdsForUser(ctx, principal.orgId, principal.userId);
  const now = Date.now();
  const grants = await listActiveGrantsForCapability(ctx.dbPort, principal.orgId, capability.id);
  for (const grant of grants) {
    if (!grantApplies(grant, principal, teamIds, now)) continue;
    const actions = parseJsonValue<string[]>(grant.actions, []);
    if (actions.includes(action)) return { allowed: true, via: "grant" };
  }
  const visibility = (capability.visibility ?? "private") as CapabilityVisibility;
  if (action === "view") {
    if (visibility === "org") return { allowed: true, via: "visibility" };
    if (visibility === "team" && capability.team_id && teamIds.includes(capability.team_id)) {
      return { allowed: true, via: "visibility" };
    }
    if (visibility === "private" && capability.created_by && capability.created_by === principal.userId) {
      return { allowed: true, via: "visibility" };
    }
  }
  // Org visibility is an access policy, not only a listing hint: roles that can read the
  // capability catalogue may use org-visible capabilities. Team/private visibility only grants
  // read access; use/run still require an explicit grant.
  if (action === "use" && visibility === "org" && roleVisible) {
    return { allowed: true, via: "visibility" };
  }
  return { allowed: false, via: "none" };
}

export async function requireCapabilityAccess(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  capability: CapabilityRow,
  action: CapabilityAction,
): Promise<void> {
  const decision = await evaluateCapabilityAccess(ctx, principal, capability, action);
  if (decision.allowed) return;
  auditFromRequest(ctx, {
    request,
    principal,
    action: "authz.denied",
    resourceType: "capability",
    resourceId: capability.id,
    outcome: "denied",
    detail: { capability_action: action, visibility: capability.visibility, role: principal.role },
  });
  throw notFound("capability not found");
}

/** Team-scoped capability management needs membership unless org_admin. */
export async function assertCapabilityTeamScope(
  ctx: AppContext,
  principal: Principal,
  teamId: string | null,
): Promise<void> {
  if (!teamId) return;
  if (canonicalRole(principal.role) === "org_admin") return;
  if (!(await isTeamMember(ctx, principal.orgId, teamId, principal.userId))) throw notFound("team not found");
}

type CapabilityMutationMode = "edit" | "publish" | "manage";

/**
 * Management mutations are tenant-scoped for org_admin and team-scoped for everyone else.
 * Publish/rollback may be performed by an operator who is explicitly scoped to the owning team,
 * or for org-visible capabilities that have no team owner. Denials use 404 + audit so callers
 * cannot probe another team's catalogue entries.
 */
export async function assertCapabilityMutationScope(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  capability: CapabilityRow,
  mode: CapabilityMutationMode,
): Promise<void> {
  if (canonicalRole(principal.role) === "org_admin") return;
  const ownsCapability = capability.created_by !== null && capability.created_by === principal.userId;
  const ownsTeam =
    capability.team_id !== null && (await isTeamAdmin(ctx, principal.orgId, capability.team_id, principal.userId));
  let allowed = ownsCapability || ownsTeam;
  if (!allowed && mode === "publish") {
    if (capability.team_id !== null) {
      allowed = await isTeamMember(ctx, principal.orgId, capability.team_id, principal.userId);
    } else {
      allowed = (capability.visibility ?? "private") === "org";
    }
  }
  if (allowed) return;
  auditFromRequest(ctx, {
    request,
    principal,
    action: "authz.denied",
    resourceType: "capability",
    resourceId: capability.id,
    outcome: "denied",
    detail: {
      capability_action: mode,
      visibility: capability.visibility,
      team_id: capability.team_id,
      role: principal.role,
    },
  });
  throw notFound("capability not found");
}

/** Moving a capability between teams is an org-admin operation even for team admins. */
export async function assertCapabilityTeamMoveScope(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  capability: CapabilityRow,
  targetTeamId: string | null | undefined,
): Promise<void> {
  if (targetTeamId === undefined || targetTeamId === capability.team_id) return;
  if (canonicalRole(principal.role) === "org_admin") return;
  auditFromRequest(ctx, {
    request,
    principal,
    action: "authz.denied",
    resourceType: "capability",
    resourceId: capability.id,
    outcome: "denied",
    detail: {
      capability_action: "team_transfer",
      current_team_id: capability.team_id,
      target_team_id: targetTeamId,
      role: principal.role,
    },
  });
  throw notFound("capability not found");
}

// ---------------------------------------------------------------------------
// Creation
// ---------------------------------------------------------------------------

export interface CreateCapabilityInput {
  key: string;
  name: string;
  description?: string | null;
  category?: string;
  team_id?: string | null;
  visibility?: CapabilityVisibility;
  content?: unknown;
  content_hash?: string;
}

export async function createCapabilityDraft(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  input: CreateCapabilityInput,
): Promise<{ capability: CapabilityRow; versions: CapabilityVersionRow[] }> {
  const visibility = input.visibility ?? (input.team_id ? "team" : "private");
  await assertCapabilityTeamScope(ctx, principal, input.team_id ?? null);
  const now = Date.now();
  const content = input.content ?? {};
  const contentHash = input.content_hash ?? canonicalContentHash(content);
  const capabilityId = randomId();
  await ctx.dbPort.withTenant(
    principal.orgId,
    async (tx) => {
      await createCapabilityDb(tx, principal.orgId, capabilityId, {
        key: input.key,
        name: input.name,
        description: input.description ?? null,
        category: input.category,
        teamId: input.team_id ?? null,
        visibility,
        createdBy: principal.userId,
      });
      await insertCapabilityVersion(tx, {
        orgId: principal.orgId,
        capabilityId,
        version: 1,
        content,
        contentHash,
        status: "draft",
        createdBy: principal.userId,
        now,
      });
    },
    { userId: principal.userId },
  );
  const capability = await ctx.dbPort.withTenant(
    principal.orgId,
    (tx) => getCapabilityDb(tx, principal.orgId, capabilityId),
    { userId: principal.userId },
  );
  if (!capability) throw new Error("capability creation failed");
  auditFromRequest(ctx, {
    request,
    principal,
    action: "capability.create",
    resourceType: "capability",
    resourceId: capability.id,
    outcome: "success",
    detail: { key: input.key, visibility, version: 1 },
  });
  return { capability, versions: await listCapabilityVersions(ctx.dbPort, principal.orgId, capability.id) };
}

export interface CreateVersionInput {
  content: unknown;
  content_hash: string;
}

export async function createDraftVersion(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  capability: CapabilityRow,
  input: CreateVersionInput,
): Promise<CapabilityVersionRow> {
  await assertCapabilityMutationScope(ctx, request, principal, capability, "edit");
  if ((capability.status ?? "active") !== "active") {
    throw conflict("capability is not active", "workspace_not_ready");
  }
  const version = await nextCapabilityVersionNumber(ctx.dbPort, principal.orgId, capability.id);
  const now = Date.now();
  await ctx.dbPort.withTenant(principal.orgId, (tx) =>
    insertCapabilityVersion(tx, {
      orgId: principal.orgId,
      capabilityId: capability.id,
      version,
      content: input.content,
      contentHash: input.content_hash,
      status: "draft",
      createdBy: principal.userId,
      now,
    }),
  );
  const created = await getCapabilityVersion(ctx.dbPort, principal.orgId, capability.id, version);
  if (!created) throw new Error("capability version creation failed");
  auditFromRequest(ctx, {
    request,
    principal,
    action: "capability.version.create",
    resourceType: "capability_version",
    resourceId: created.id,
    outcome: "success",
    detail: { capability_id: capability.id, version, content_hash: input.content_hash },
  });
  return created;
}

// ---------------------------------------------------------------------------
// Publish / rollback / lifecycle
// ---------------------------------------------------------------------------

async function currentPublishedHash(db: DatabasePort, orgId: string, capability: CapabilityRow): Promise<string | null> {
  if (capability.current_version === null) return null;
  const version = await getCapabilityVersion(db, orgId, capability.id, capability.current_version);
  return version?.content_hash ?? null;
}

async function emitCapabilityEvent(
  ctx: AppContext,
  topic: string,
  capability: CapabilityRow,
  version: number,
  contentHash: string | null,
): Promise<void> {
  await enqueueOutbox(
    ctx,
    topic,
    {
      capability_id: capability.id,
      version,
      content_hash: contentHash,
      org_id: capability.org_id,
      status: capability.status,
    },
    capability.org_id,
  );
}

export async function publishVersion(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  capability: CapabilityRow,
  versionNumber: number,
): Promise<{ idempotent: boolean; version: CapabilityVersionRow }> {
  await assertCapabilityMutationScope(ctx, request, principal, capability, "publish");
  if ((capability.status ?? "active") !== "active") throw conflict("capability is not active", "workspace_not_ready");
  const target = await getCapabilityVersion(ctx.dbPort, principal.orgId, capability.id, versionNumber);
  if (!target) throw notFound("capability version not found");
  if (target.status === "published" && capability.current_version === target.version) {
    return { idempotent: true, version: target };
  }
  if (target.status !== "draft") {
    throw conflict("only a draft version can be published", "workspace_not_ready");
  }
  const activeGrants = await countActiveGrantsForCapability(ctx.dbPort, principal.orgId, capability.id);
  if (activeGrants > 0) {
    // Grant-scope validation: every active grant must currently point at the published label
    // before we roll the old version back. A mismatch means grants and catalogue disagree.
    const grants = await listActiveGrantsForCapability(ctx.dbPort, principal.orgId, capability.id);
    const inconsistent = grants.filter((grant) => grant.capability_version !== capability.version);
    if (inconsistent.length > 0) {
      throw conflict("active capability grants reference an unexpected version", "workspace_not_ready");
    }
  }
  const now = Date.now();
  const versionLabel = String(target.version);
  await ctx.dbPort.withTenant(
    principal.orgId,
    async (tx) => {
      if (capability.current_version !== null && capability.current_version !== target.version) {
        const previous = await getCapabilityVersionDb(tx, principal.orgId, capability.id, capability.current_version);
        if (previous && previous.status === "published") {
          await setCapabilityVersionStatus(tx, principal.orgId, previous.id, "rolled_back", null);
        }
      }
      await setCapabilityVersionStatus(tx, principal.orgId, target.id, "published", now);
      const repointed = await repointActiveGrantsVersion(tx, principal.orgId, capability.id, versionLabel);
      if (repointed !== activeGrants) {
        throw conflict("capability grant scope changed during publish", "workspace_not_ready");
      }
      await updateCapabilityCatalog(tx, principal.orgId, capability.id, {
        version: versionLabel,
        currentVersion: target.version,
        publishedAt: now,
        updatedAt: now,
      });
    },
    { userId: principal.userId },
  );
  const published = (await getCapabilityVersion(ctx.dbPort, principal.orgId, capability.id, target.version)) ?? target;
  const updated: CapabilityRow = {
    ...capability,
    version: versionLabel,
    current_version: target.version,
    published_at: now,
    updated_at: now,
  };
  await emitCapabilityEvent(ctx, "capability.published", updated, target.version, target.content_hash);
  auditFromRequest(ctx, {
    request,
    principal,
    action: "capability.version.publish",
    resourceType: "capability_version",
    resourceId: target.id,
    outcome: "success",
    detail: { capability_id: capability.id, version: target.version, content_hash: target.content_hash },
  });
  return { idempotent: false, version: published };
}

export async function rollbackVersion(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  capability: CapabilityRow,
  targetVersion: number,
): Promise<CapabilityVersionRow> {
  await assertCapabilityMutationScope(ctx, request, principal, capability, "publish");
  if ((capability.status ?? "active") !== "active") throw conflict("capability is not active", "workspace_not_ready");
  const target = await getCapabilityVersion(ctx.dbPort, principal.orgId, capability.id, targetVersion);
  if (!target) throw notFound("capability version not found");
  if (target.status === "draft") throw conflict("cannot roll back to a draft version", "workspace_not_ready");
  const newVersion = await nextCapabilityVersionNumber(ctx.dbPort, principal.orgId, capability.id);
  const now = Date.now();
  let newVersionId = "";
  await ctx.dbPort.withTenant(
    principal.orgId,
    async (tx) => {
      newVersionId = await insertCapabilityVersion(tx, {
        orgId: principal.orgId,
        capabilityId: capability.id,
        version: newVersion,
        content: parseJsonValue(target.content, {}),
        contentHash: target.content_hash,
        status: "published",
        createdBy: principal.userId,
        now,
        publishedAt: now,
      });
      if (capability.current_version !== null && capability.current_version !== newVersion) {
        const previous = await getCapabilityVersionDb(tx, principal.orgId, capability.id, capability.current_version);
        if (previous && previous.status === "published") {
          await setCapabilityVersionStatus(tx, principal.orgId, previous.id, "rolled_back", null);
        }
      }
      const activeGrants = await countActiveGrantsForCapability(tx, principal.orgId, capability.id);
      const repointed = await repointActiveGrantsVersion(tx, principal.orgId, capability.id, String(newVersion));
      if (repointed !== activeGrants) throw conflict("capability grant scope changed during rollback", "workspace_not_ready");
      await updateCapabilityCatalog(tx, principal.orgId, capability.id, {
        version: String(newVersion),
        currentVersion: newVersion,
        publishedAt: now,
        updatedAt: now,
      });
    },
    { userId: principal.userId },
  );
  const created = await getCapabilityVersion(ctx.dbPort, principal.orgId, capability.id, newVersion);
  if (!created) throw new Error("capability rollback failed");
  const updated: CapabilityRow = { ...capability, version: String(newVersion), current_version: newVersion, published_at: now };
  await emitCapabilityEvent(ctx, "capability.published", updated, newVersion, target.content_hash);
  auditFromRequest(ctx, {
    request,
    principal,
    action: "capability.version.rollback",
    resourceType: "capability_version",
    resourceId: newVersionId || created.id,
    outcome: "success",
    detail: { capability_id: capability.id, from_version: targetVersion, version: newVersion, content_hash: target.content_hash },
  });
  return created;
}

export async function deprecateCapability(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  capability: CapabilityRow,
): Promise<CapabilityRow> {
  await assertCapabilityMutationScope(ctx, request, principal, capability, "manage");
  const status = (capability.status ?? "active") as CapabilityLifecycle;
  if (status === "offline") throw conflict("capability is offline", "workspace_not_ready");
  if (status === "deprecated") return capability;
  const now = Date.now();
  await ctx.dbPort.withTenant(
    principal.orgId,
    (tx) =>
      updateCapabilityCatalog(tx, principal.orgId, capability.id, { status: "deprecated", updatedAt: now }),
    { userId: principal.userId },
  );
  const updated: CapabilityRow = { ...capability, status: "deprecated", updated_at: now };
  const hash = await currentPublishedHash(ctx.dbPort, principal.orgId, updated);
  await emitCapabilityEvent(ctx, "capability.deprecated", updated, updated.current_version ?? 0, hash);
  auditFromRequest(ctx, {
    request,
    principal,
    action: "capability.deprecate",
    resourceType: "capability",
    resourceId: capability.id,
    outcome: "success",
    detail: { version: updated.current_version, content_hash: hash },
  });
  return updated;
}

export async function offlineCapability(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  capability: CapabilityRow,
): Promise<CapabilityRow> {
  const status = (capability.status ?? "active") as CapabilityLifecycle;
  await assertCapabilityMutationScope(ctx, request, principal, capability, "manage");
  const now = Date.now();
  let revoked = 0;
  await ctx.dbPort.withTenant(
    principal.orgId,
    async (tx) => {
      revoked = await revokeAllGrantsForCapability(tx, principal.orgId, capability.id, now);
      await updateCapabilityCatalog(tx, principal.orgId, capability.id, {
        status: "offline",
        enabled: false,
        updatedAt: now,
      });
    },
    { userId: principal.userId },
  );
  if (status === "offline") return capability;
  const updated: CapabilityRow = { ...capability, status: "offline", enabled: false, updated_at: now };
  const hash = await currentPublishedHash(ctx.dbPort, principal.orgId, updated);
  await emitCapabilityEvent(ctx, "capability.offline", updated, updated.current_version ?? 0, hash);
  auditFromRequest(ctx, {
    request,
    principal,
    action: "capability.offline",
    resourceType: "capability",
    resourceId: capability.id,
    outcome: "success",
    detail: { revoked_grants: revoked, version: updated.current_version },
  });
  return updated;
}

// ---------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------

export interface CreateGrantInput {
  capability_id: string;
  subject_type: CapabilitySubjectType;
  subject_id: string;
  actions: string[];
  reason?: string | null;
  expires_at?: number | null;
}

export function normalizeActions(actions: string[]): CapabilityAction[] {
  const allowed = new Set<string>(CAPABILITY_ACTIONS);
  const unique = [...new Set(actions)];
  for (const action of unique) {
    if (!allowed.has(action)) throw badRequest(`unsupported capability action: ${action}`, { actions: unique });
  }
  return unique as CapabilityAction[];
}

/**
 * A non-org-admin may grant only from a capability owned by a team they administer.
 * Team-less org-visible capabilities are intentionally grantable by team admins to their own
 * team/user scope; private or team-owned catalogue rows are never visible through this path.
 */
function capabilityWithinAdminScope(
  capability: CapabilityRow,
  adminTeams: string[],
): boolean {
  if (capability.team_id !== null) return adminTeams.includes(capability.team_id);
  return (capability.visibility ?? "private") === "org";
}

export async function createGrant(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  capability: CapabilityRow,
  input: CreateGrantInput,
): Promise<CapabilityGrantRow> {
  const isOrgAdmin = canonicalRole(principal.role) === "org_admin";
  if (isOrgAdmin) {
    await assertCapabilityTeamScope(ctx, principal, capability.team_id);
  } else {
    // Only team_admin (or an org_admin) may grant: both the capability owner and the subject
    // must be inside the teams this team_admin manages.
    if (!input.subject_id) throw notFound("grant subject not found");
    const adminTeams = await listAdminTeamIds(ctx, principal.orgId, principal.userId);
    if (!capabilityWithinAdminScope(capability, adminTeams)) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "capability.grant.denied",
        resourceType: "capability",
        resourceId: capability.id,
        outcome: "denied",
        detail: {
          subject_type: input.subject_type,
          subject_id: input.subject_id,
          capability_team_id: capability.team_id,
          visibility: capability.visibility,
          reason: "capability_outside_admin_scope",
        },
      });
      throw notFound("capability not found");
    }
    const withinTeam =
      input.subject_type === "team"
        ? adminTeams.includes(input.subject_id)
        : await userBelongsToAnyTeam(ctx, principal.orgId, input.subject_id, adminTeams);
    if (!withinTeam) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "capability.grant.denied",
        resourceType: "capability",
        resourceId: capability.id,
        outcome: "denied",
        detail: { subject_type: input.subject_type, subject_id: input.subject_id, reason: "cross_team_requires_org_admin" },
      });
      throw notFound("capability not found");
    }
  }
  if ((capability.status ?? "active") !== "active") throw conflict("capability is not active", "workspace_not_ready");
  const existing = await listActiveGrantsForCapability(ctx.dbPort, principal.orgId, capability.id);
  if (existing.some((grant) => grant.subject_type === input.subject_type && grant.subject_id === input.subject_id)) {
    throw conflict("an active grant already exists for this subject", "workspace_not_ready");
  }
  const now = Date.now();
  const currentVersion = String(capability.current_version ?? capability.version ?? "1");
  let grantId = "";
  await ctx.dbPort.withTenant(principal.orgId, async (tx) => {
    grantId = await insertCapabilityGrant(tx, {
      orgId: principal.orgId,
      teamId: capability.team_id,
      capabilityId: capability.id,
      capabilityVersion: currentVersion,
      subjectType: input.subject_type,
      subjectId: input.subject_id,
      actions: input.actions,
      reason: input.reason ?? null,
      grantedBy: principal.userId,
      expiresAt: input.expires_at ?? null,
      now,
    });
  });
  const grants = await listActiveGrantsForCapability(ctx.dbPort, principal.orgId, capability.id);
  const created = grants.find((grant) => grant.id === grantId);
  auditFromRequest(ctx, {
    request,
    principal,
    action: "capability.grant.create",
    resourceType: "capability_grant",
    resourceId: grantId,
    outcome: "success",
    detail: {
      capability_id: capability.id,
      subject_type: input.subject_type,
      subject_id: input.subject_id,
      actions: input.actions,
    },
  });
  if (!created) throw new Error("capability grant creation failed");
  return created;
}

/**
 * Non-admin grant revocation is limited to the grant owner, or grants on capability/assets
 * and subjects that both fall inside the teams they administer. This prevents a team_admin
 * from using another team's capability as a grant or revocation pivot.
 */
export async function assertGrantRevokeScope(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  grant: CapabilityGrantRow,
  capability: CapabilityRow,
): Promise<void> {
  if (canonicalRole(principal.role) === "org_admin") return;
  if (grant.granted_by === principal.userId) return;
  const adminTeams = await listAdminTeamIds(ctx, principal.orgId, principal.userId);
  const capabilityInScope = capabilityWithinAdminScope(capability, adminTeams);
  const subjectInScope =
    grant.subject_type === "team"
      ? grant.subject_id !== null && adminTeams.includes(grant.subject_id)
      : grant.subject_id !== null && (await userBelongsToAnyTeam(ctx, principal.orgId, grant.subject_id, adminTeams));
  if (capabilityInScope && subjectInScope) return;
  auditFromRequest(ctx, {
    request,
    principal,
    action: "capability.grant.denied",
    resourceType: "capability_grant",
    resourceId: grant.id,
    outcome: "denied",
    detail: {
      capability_id: grant.capability_id,
      capability_team_id: capability.team_id,
      subject_type: grant.subject_type,
      subject_id: grant.subject_id,
      reason: capabilityInScope ? "grant_outside_admin_scope" : "capability_outside_admin_scope",
    },
  });
  throw notFound("capability grant not found");
}

export async function revokeGrant(
  ctx: AppContext,
  request: FastifyRequest,
  principal: Principal,
  grant: CapabilityGrantRow,
): Promise<void> {
  const now = Date.now();
  const changed = await ctx.dbPort.withTenant(
    principal.orgId,
    (tx) => revokeCapabilityGrant(tx, principal.orgId, grant.id, now),
    { userId: principal.userId },
  );
  if (!changed) throw notFound("capability grant not found");
  auditFromRequest(ctx, {
    request,
    principal,
    action: "capability.grant.revoke",
    resourceType: "capability_grant",
    resourceId: grant.id,
    outcome: "success",
    detail: { capability_id: grant.capability_id, subject_type: grant.subject_type, subject_id: grant.subject_id },
  });
}
