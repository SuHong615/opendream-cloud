// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { DatabasePort } from "../db/port";
import { updateTenantScope } from "../db/port";
import type { Env } from "../env";
import type { Principal, SessionPayload } from "../types";
import { ApiError, unauthorized } from "../lib/errors";
import { hashApiKey, sha256Hex, verifyCookie } from "../lib/crypto";
import { parseCookies } from "../lib/http";
import { canonicalRole, type TenantRole } from "../lib/permissions";
import type { FastifyRequest } from "fastify";
import { validateDbSession } from "./sessions";
import { findUserByEmail as findIdentityByEmail, ensureUser } from "./identity";
import { bootstrapWorkspaceEntitlement } from "../repositories/workspace-entitlements";

export interface UserRecord {
  id: string;
  email: string;
  display_name: string;
  status: string;
  created_at: number;
}

export interface MembershipRecord {
  org_id: string;
  role: string;
}

export async function findUserByEmail(db: DatabasePort, email: string): Promise<UserRecord | undefined> {
  return findIdentityByEmail(db, email);
}

export async function findUserById(db: DatabasePort, id: string): Promise<UserRecord | undefined> {
  return (
    (await db.get<UserRecord>("SELECT id, email, display_name, status, created_at FROM users WHERE id = ?", [id])) ?? undefined
  );
}

export async function findMembership(db: DatabasePort, orgId: string, userId: string): Promise<MembershipRecord | undefined> {
  return (
    (await db.withTenant(
      orgId,
      (tx) =>
        tx.get<MembershipRecord>("SELECT org_id, role FROM memberships WHERE org_id = ? AND user_id = ? AND status = 'active'", [
          orgId,
          userId,
        ]),
      { userId },
    )) ?? undefined
  );
}

export async function firstMembership(db: DatabasePort, userId: string): Promise<MembershipRecord | undefined> {
  // Bootstrap look-up before the org is known: scoped to this user's own membership rows.
  return (
    (await db.runWithScope({ userId }, () =>
      db.get<MembershipRecord>(
        "SELECT org_id, role FROM memberships WHERE user_id = ? AND status = 'active' ORDER BY created_at LIMIT 1",
        [userId],
      ),
    )) ?? undefined
  );
}

export async function findUserInOrg(db: DatabasePort, orgId: string, userId: string): Promise<UserRecord | undefined> {
  return (
    (await db.withTenant(
      orgId,
      (tx) => tx.get<UserRecord>("SELECT id, email, display_name, status, created_at FROM users WHERE id = ?", [userId]),
      { userId },
    )) ?? undefined
  );
}

export async function listMembershipsWithOrgs(
  db: DatabasePort,
  orgId: string,
  userId: string,
): Promise<Array<{ org_id: string; role: string; slug: string; name: string; plan: string }>> {
  return db.runWithScope({ orgId, userId }, () =>
    db.all<{ org_id: string; role: string; slug: string; name: string; plan: string }>(
      `SELECT m.org_id, m.role, o.slug, o.name, o.plan FROM memberships m JOIN orgs o ON o.id = m.org_id
       WHERE m.user_id = ? AND m.status = 'active' ORDER BY m.created_at`,
      [userId],
    ),
  );
}

export async function orgEntitlements(
  db: DatabasePort,
  orgId: string,
  userId: string,
): Promise<{ max_workspaces: number; features: string[] }> {
  const quota = await db.withTenant(
    orgId,
    (tx) => tx.get<{ workspaces: number }>("SELECT workspaces FROM org_quotas WHERE org_id = ?", [orgId]),
    { userId },
  );
  return { max_workspaces: Number(quota?.workspaces ?? 10), features: [] };
}
export async function findOrgSummary(
  db: DatabasePort,
  orgId: string,
  userId: string,
): Promise<{ id: string; slug: string; name: string; plan: string } | undefined> {
  return (
    (await db.withTenant(
      orgId,
      (tx) => tx.get<{ id: string; slug: string; name: string; plan: string }>("SELECT id, slug, name, plan FROM orgs WHERE id = ?", [orgId]),
      { userId },
    )) ?? undefined
  );
}

function effectiveRole(role: string): TenantRole {
  return canonicalRole(role) ?? "viewer";
}

/**
 * dev-login only (`ALLOW_DEV_LOGIN=1`, never production): idempotently creates a personal org
 * with an `org_admin` membership and default team. OIDC never calls this path.
 */
export async function ensureDevIdentity(
  db: DatabasePort,
  email: string,
): Promise<{ user: UserRecord; org: { id: string; slug: string; name: string; plan: string }; role: TenantRole }> {
  const normalized = email.trim().toLowerCase();
  const existing = await findIdentityByEmail(db, normalized);
  if (existing) {
    const membership = await firstMembership(db, existing.id);
    if (!membership) throw new ApiError({ code: "forbidden", message: "user has no active organization" });
    const org = await db.withTenant(
      membership.org_id,
      (tx) => tx.get<{ id: string; slug: string; name: string; plan: string }>("SELECT id, slug, name, plan FROM orgs WHERE id = ?", [membership.org_id]),
      { userId: existing.id },
    );
    if (!org) throw new ApiError({ code: "internal_error", message: "organization missing" });
    await db.withTenant(membership.org_id, (tx) => tx.run("UPDATE users SET last_login_at = ? WHERE id = ?", [Date.now(), existing.id]), {
      userId: existing.id,
    });
    return { user: existing, org, role: effectiveRole(membership.role) };
  }

  const now = Date.now();
  const userId = crypto.randomUUID();
  const orgId = crypto.randomUUID();
  const slug = `u-${userId.slice(0, 8)}`;
  const displayName = normalized.split("@")[0] ?? "User";
  await db.withTenant(
    orgId,
    async (tx) => {
      await ensureUser(tx, { id: userId, email: normalized, displayName, now });
      await tx.run(
        "INSERT INTO orgs (id, slug, name, kind, plan, data_region, status, created_at) VALUES (?, ?, ?, 'personal', 'free', 'cn-hangzhou', 'active', ?)",
        [orgId, slug, `${displayName} workspace`, now],
      );
      await tx.run(
        "INSERT INTO memberships (id, org_id, user_id, role, status, joined_at, created_at) VALUES (?, ?, ?, 'org_admin', 'active', ?, ?)",
        [crypto.randomUUID(), orgId, userId, now, now],
      );
      // P0-M1 invariant: every org has exactly one default team; new tenants create it eagerly.
      const teamId = crypto.randomUUID();
      await tx.run(
        "INSERT INTO teams (id, org_id, slug, name, description, is_default, created_at, updated_at) VALUES (?, ?, 'default', 'Default', 'Default team', TRUE, ?, ?)",
        [teamId, orgId, now, now],
      );
      await tx.run(
        "INSERT INTO team_members (id, org_id, team_id, user_id, role, created_at) VALUES (?, ?, ?, ?, 'team_admin', ?)",
        [crypto.randomUUID(), orgId, teamId, userId, now],
      );
      await bootstrapWorkspaceEntitlement(tx, { orgId, userId, teamId, now, source: "dev_login" });
    },
    { userId },
  );
  const user = await findUserInOrg(db, orgId, userId);
  if (!user) throw new ApiError({ code: "internal_error", message: "user creation failed" });
  return { user, org: { id: orgId, slug, name: `${displayName} workspace`, plan: "free" }, role: "org_admin" };
}

export function parseSession(env: Env, cookieHeader: string | undefined): SessionPayload | undefined {
  const cookies = parseCookies(cookieHeader);
  const token = cookies["__Host-oc_session"];
  if (!token) return undefined;
  const payload = verifyCookie<SessionPayload>(env.SESSION_SECRET, token);
  if (!payload) return undefined;
  if (typeof payload.exp !== "number" || payload.exp <= Date.now()) return undefined;
  if (typeof payload.sid !== "string") return undefined;
  return payload;
}

/**
 * Session principal is derived from the signed cookie, then revalidated against the `sessions`
 * row (revocation authority) and memberships/users. The payload role is never trusted ahead of
 * the DB; legacy M1 role names are normalized to the six P0-M2 roles.
 */
export async function requireSessionPrincipal(env: Env, db: DatabasePort, request: FastifyRequest): Promise<Principal> {
  const payload = parseSession(env, request.headers.cookie);
  if (!payload) throw unauthorized("Session missing or expired");
  const session = await validateDbSession(db, payload);
  if (!session) throw unauthorized("Session expired or revoked");
  const membership = await findMembership(db, payload.org, payload.sub);
  if (!membership) throw unauthorized("Session organization is no longer accessible");
  const user = await db.withTenant(
    payload.org,
    (tx) => tx.get<UserRecord>("SELECT id, email, display_name, status, created_at FROM users WHERE id = ?", [payload.sub]),
    { userId: payload.sub },
  );
  if (!user || user.status !== "active") throw unauthorized("Account is not active");
  return {
    kind: "session",
    userId: payload.sub,
    orgId: payload.org,
    role: effectiveRole(membership.role),
    scopes: ["*"],
    sessionId: payload.sid,
  };
}

export function apiKeyPrefix(plaintext: string): string | undefined {
  if (!plaintext.startsWith("ock_") || plaintext.length < 15) return undefined;
  return plaintext.slice(0, 14);
}

function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
    } catch {
      return [];
    }
  }
  return [];
}

export async function authenticateApiKey(env: Env, db: DatabasePort, plaintext: string): Promise<Principal> {
  const prefix = apiKeyPrefix(plaintext);
  if (!prefix) throw unauthorized("Invalid API key");
  const row = await db.runWithScope({ apiKeyPrefix: prefix }, () =>
    db.get<{
      id: string;
      org_id: string;
      user_id: string;
      key_hash: string;
      scopes: unknown;
      expires_at: number | null;
      revoked_at: number | null;
    }>("SELECT id, org_id, user_id, key_hash, scopes, expires_at, revoked_at FROM api_keys WHERE prefix = ?", [prefix]),
  );
  if (!row) throw unauthorized("Invalid API key");
  if (row.revoked_at !== null) throw unauthorized("API key revoked");
  if (row.expires_at !== null && row.expires_at <= Date.now()) throw unauthorized("API key expired");
  if (hashApiKey(env.APIKEY_PEPPER, plaintext) !== row.key_hash) throw unauthorized("Invalid API key");
  const membership = await db.withTenant(
    row.org_id,
    (tx) =>
      tx.get<MembershipRecord>("SELECT org_id, role FROM memberships WHERE org_id = ? AND user_id = ? AND status = 'active'", [
        row.org_id,
        row.user_id,
      ]),
    { userId: row.user_id },
  );
  if (!membership) throw unauthorized("API key owner is not a member");
  await db.withTenant(row.org_id, (tx) => tx.run("UPDATE api_keys SET last_used_at = ? WHERE id = ?", [Date.now(), row.id]), {
    userId: row.user_id,
  });
  // The rest of the request now runs in the key owner's tenant context.
  updateTenantScope({ orgId: row.org_id, userId: row.user_id, apiKeyPrefix: prefix });
  return {
    kind: "api_key",
    userId: row.user_id,
    orgId: row.org_id,
    role: effectiveRole(membership.role),
    scopes: stringArray(row.scopes),
    apiKeyId: row.id,
  };
}

/**
 * Desktop device token (`odc_...`) principal. The `desktop_devices` row is the revocation
 * authority (revoked or missing -> 401) and carries the owning org/user; the user's live
 * membership supplies the role, exactly like the session path, so role changes and org removal
 * take effect immediately. The request scope is widened to org/user after authentication.
 */
export async function authenticateDevice(env: Env, db: DatabasePort, token: string): Promise<Principal> {
  if (!token.startsWith("odc_") || token.length < 15) throw unauthorized("Invalid device token");
  const tokenHash = sha256Hex(token);
  const device = await db.runWithScope({ deviceTokenHash: tokenHash }, () =>
    db.get<{
      id: string;
      org_id: string;
      user_id: string;
      revoked_at: number | null;
    }>("SELECT id, org_id, user_id, revoked_at FROM desktop_devices WHERE token_hash = ?", [tokenHash]),
  );
  if (!device || device.revoked_at !== null) throw unauthorized("invalid or revoked device token");
  const membership = await db.withTenant(
    device.org_id,
    (tx) =>
      tx.get<MembershipRecord>("SELECT org_id, role FROM memberships WHERE org_id = ? AND user_id = ? AND status = 'active'", [
        device.org_id,
        device.user_id,
      ]),
    { userId: device.user_id },
  );
  if (!membership) throw unauthorized("Device owner is not an active member");
  await db.withTenant(device.org_id, (tx) => tx.run("UPDATE desktop_devices SET last_seen_at = ? WHERE id = ?", [Date.now(), device.id]), {
    userId: device.user_id,
  });
  // The rest of the request now runs in the device owner's tenant context.
  updateTenantScope({ orgId: device.org_id, userId: device.user_id });
  return {
    kind: "device",
    userId: device.user_id,
    orgId: device.org_id,
    role: effectiveRole(membership.role),
    scopes: ["*"],
    deviceId: device.id,
  };
}

/** Session or API Key. API Key is accepted only via `Authorization: Bearer ock_...`. */
export async function requirePrincipal(env: Env, db: DatabasePort, request: FastifyRequest): Promise<Principal> {
  const authorization = request.headers.authorization;
  if (typeof authorization === "string" && authorization.startsWith("Bearer ")) {
    const token = authorization.slice("Bearer ".length).trim();
    if (token.startsWith("odc_")) return authenticateDevice(env, db, token);
    return authenticateApiKey(env, db, token);
  }
  return requireSessionPrincipal(env, db, request);
}
