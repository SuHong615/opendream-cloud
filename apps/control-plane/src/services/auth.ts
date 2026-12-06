// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { DatabasePort } from "../db/port";
import { updateTenantScope } from "../db/port";
import type { Env } from "../env";
import type { Principal, SessionPayload } from "../types";
import { ApiError, unauthorized } from "../lib/errors";
import { hashApiKey, verifyCookie } from "../lib/crypto";
import { parseCookies } from "../lib/http";
import type { OrgRole } from "../lib/constants";
import type { FastifyRequest } from "fastify";

const REVOKED = new Set<string>();

export function revokeSession(sid: string): void {
  REVOKED.add(sid);
}

export function isSessionRevoked(sid: string): boolean {
  return REVOKED.has(sid);
}

export interface UserRecord {
  id: string;
  email: string;
  display_name: string;
  status: string;
  created_at: number;
}

export interface MembershipRecord {
  org_id: string;
  role: OrgRole;
}

export async function findUserByEmail(db: DatabasePort, email: string): Promise<UserRecord | undefined> {
  return (
    (await db.get<UserRecord>("SELECT id, email, display_name, status, created_at FROM users WHERE email = ?", [
      email.toLowerCase(),
    ])) ?? undefined
  );
}

export async function findUserById(db: DatabasePort, id: string): Promise<UserRecord | undefined> {
  return (
    (await db.get<UserRecord>("SELECT id, email, display_name, status, created_at FROM users WHERE id = ?", [id])) ?? undefined
  );
}

export async function findMembership(db: DatabasePort, orgId: string, userId: string): Promise<MembershipRecord | undefined> {
  return (
    (await db.get<MembershipRecord>(
      "SELECT org_id, role FROM memberships WHERE org_id = ? AND user_id = ? AND status = 'active'",
      [orgId, userId],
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

/** dev-login / OIDC：幂等创建 user + personal org + owner membership（同时建默认 team）。 */
export async function ensureDevIdentity(
  db: DatabasePort,
  email: string,
): Promise<{ user: UserRecord; org: { id: string; slug: string; name: string }; role: OrgRole }> {
  const normalized = email.trim().toLowerCase();
  const existing = await findUserByEmail(db, normalized);
  if (existing) {
    const membership = await firstMembership(db, existing.id);
    if (!membership) throw new ApiError({ code: "forbidden", message: "user has no active organization" });
    const org = await db.withTenant(
      membership.org_id,
      (tx) => tx.get<{ id: string; slug: string; name: string }>("SELECT id, slug, name FROM orgs WHERE id = ?", [membership.org_id]),
      { userId: existing.id },
    );
    if (!org) throw new ApiError({ code: "internal_error", message: "organization missing" });
    await db.run("UPDATE users SET last_login_at = ? WHERE id = ?", [Date.now(), existing.id]);
    return { user: existing, org, role: membership.role };
  }

  const now = Date.now();
  const userId = crypto.randomUUID();
  const orgId = crypto.randomUUID();
  const slug = `u-${userId.slice(0, 8)}`;
  const displayName = normalized.split("@")[0] ?? "User";
  await db.withTenant(
    orgId,
    async (tx) => {
      await tx.run(
        "INSERT INTO users (id, email, display_name, locale, status, last_login_at, created_at) VALUES (?, ?, ?, 'zh-CN', 'active', ?, ?)",
        [userId, normalized, displayName, now, now],
      );
      await tx.run(
        "INSERT INTO orgs (id, slug, name, kind, plan, data_region, status, created_at) VALUES (?, ?, ?, 'personal', 'free', 'cn-hangzhou', 'active', ?)",
        [orgId, slug, `${displayName} workspace`, now],
      );
      await tx.run(
        "INSERT INTO memberships (id, org_id, user_id, role, status, joined_at, created_at) VALUES (?, ?, ?, 'owner', 'active', ?, ?)",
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
    },
    { userId },
  );
  const user = await findUserById(db, userId);
  if (!user) throw new ApiError({ code: "internal_error", message: "user creation failed" });
  return { user, org: { id: orgId, slug, name: `${displayName} workspace` }, role: "owner" };
}

export function parseSession(env: Env, cookieHeader: string | undefined): SessionPayload | undefined {
  const cookies = parseCookies(cookieHeader);
  const token = cookies["__Host-oc_session"];
  if (!token) return undefined;
  const payload = verifyCookie<SessionPayload>(env.SESSION_SECRET, token);
  if (!payload) return undefined;
  if (typeof payload.exp !== "number" || payload.exp <= Date.now()) return undefined;
  if (typeof payload.sid !== "string" || REVOKED.has(payload.sid)) return undefined;
  return payload;
}

/**
 * Session principal is derived from the signed cookie, then revalidated against memberships
 * and users (DB is the source of truth for role; DATA-MODEL §3.1). The payload role is only
 * a fallback for very old cookies and is never trusted ahead of the DB.
 */
export async function requireSessionPrincipal(env: Env, db: DatabasePort, request: FastifyRequest): Promise<Principal> {
  const payload = parseSession(env, request.headers.cookie);
  if (!payload) throw unauthorized("Session missing or expired");
  const membership = await db.runWithScope({ orgId: payload.org, userId: payload.sub }, () =>
    db.get<MembershipRecord>(
      "SELECT org_id, role FROM memberships WHERE org_id = ? AND user_id = ? AND status = 'active'",
      [payload.org, payload.sub],
    ),
  );
  if (!membership) throw unauthorized("Session organization is no longer accessible");
  const user = await db.get<UserRecord>("SELECT id, email, display_name, status, created_at FROM users WHERE id = ?", [payload.sub]);
  if (!user || user.status !== "active") throw unauthorized("Account is not active");
  return {
    kind: "session",
    userId: payload.sub,
    orgId: payload.org,
    role: membership.role,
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
    (tx) => tx.get<MembershipRecord>("SELECT org_id, role FROM memberships WHERE org_id = ? AND user_id = ? AND status = 'active'", [row.org_id, row.user_id]),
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
    role: membership.role,
    scopes: stringArray(row.scopes),
    apiKeyId: row.id,
  };
}

/** Session or API Key. API Key is accepted only via `Authorization: Bearer ock_...`. */
export async function requirePrincipal(env: Env, db: DatabasePort, request: FastifyRequest): Promise<Principal> {
  const authorization = request.headers.authorization;
  if (typeof authorization === "string" && authorization.startsWith("Bearer ")) {
    return authenticateApiKey(env, db, authorization.slice("Bearer ".length).trim());
  }
  return requireSessionPrincipal(env, db, request);
}
