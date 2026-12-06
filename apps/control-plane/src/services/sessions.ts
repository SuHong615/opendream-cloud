// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { DatabasePort } from "../db/port";
import type { SessionPayload } from "../types";
import { randomId } from "../lib/crypto";
import { SESSION_TTL_SECONDS } from "../lib/constants";

/**
 * Server-side session store. The signed cookie only carries `sid` (plus legacy hints); the
 * `sessions` row is the authority for expiry and revocation, so logout / SCIM deactivation /
 * role downgrade / IdP change invalidate every replica immediately.
 */
export interface SessionRecord {
  id: string;
  org_id: string;
  user_id: string;
  csrf_token: string | null;
  user_agent: string | null;
  ip: string | null;
  created_at: number;
  expires_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
}

export interface NewSession {
  sid: string;
  csrfToken: string;
  expiresAt: number;
}

export async function createDbSession(
  db: DatabasePort,
  input: { orgId: string; userId: string; ip?: string | null; userAgent?: string | null; ttlSeconds?: number },
): Promise<NewSession> {
  const sid = randomId();
  const csrfToken = randomId();
  const now = Date.now();
  const expiresAt = now + (input.ttlSeconds ?? SESSION_TTL_SECONDS) * 1000;
  await db.withTenant(
    input.orgId,
    (tx) =>
      tx.run(
        `INSERT INTO sessions (id, org_id, user_id, csrf_token, user_agent, ip, created_at, expires_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [sid, input.orgId, input.userId, csrfToken, input.userAgent ?? null, input.ip ?? null, now, expiresAt, now],
      ),
    { userId: input.userId },
  );
  return { sid, csrfToken, expiresAt };
}

export async function findDbSession(db: DatabasePort, orgId: string, sid: string): Promise<SessionRecord | undefined> {
  const row = await db.withTenant(
    orgId,
    (tx) => tx.get<SessionRecord>("SELECT * FROM sessions WHERE id = ? AND org_id = ?", [sid, orgId]),
    { userId: undefined },
  );
  return row ?? undefined;
}

/** Validate a signed-cookie payload against the DB; returns undefined when missing/expired/revoked. */
export async function validateDbSession(
  db: DatabasePort,
  payload: SessionPayload,
): Promise<SessionRecord | undefined> {
  if (typeof payload.sid !== "string" || payload.sid.length === 0) return undefined;
  const row = await findDbSession(db, payload.org, payload.sid);
  if (!row) return undefined;
  if (row.user_id !== payload.sub) return undefined;
  if (row.revoked_at !== null) return undefined;
  if (row.expires_at <= Date.now()) return undefined;
  const now = Date.now();
  await db.withTenant(
    payload.org,
    (tx) => tx.run("UPDATE sessions SET last_seen_at = ? WHERE id = ?", [now, row.id]),
    { userId: payload.sub },
  );
  return { ...row, last_seen_at: now };
}

export async function revokeDbSession(db: DatabasePort, orgId: string, sid: string): Promise<boolean> {
  const result = await db.withTenant(
    orgId,
    (tx) => tx.run("UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [Date.now(), sid]),
    { userId: undefined },
  );
  return result.changes > 0;
}

/** Revoke every session of a user inside one org. Used by SCIM deactivation and role downgrade. */
export async function revokeUserSessions(
  db: DatabasePort,
  orgId: string,
  userId: string,
  options: { exceptSid?: string } = {},
): Promise<number> {
  const result = await db.withTenant(
    orgId,
    (tx) =>
      options.exceptSid
        ? tx.run("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL", [
            Date.now(),
            userId,
            options.exceptSid,
          ])
        : tx.run("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", [Date.now(), userId]),
    { userId },
  );
  return result.changes;
}

/** Revoke all sessions of a user across every org they currently belong to (logout?all=1). */
export async function revokeAllSessionsForUser(
  db: DatabasePort,
  userId: string,
  orgIds: string[],
): Promise<number> {
  let revoked = 0;
  for (const orgId of orgIds) revoked += await revokeUserSessions(db, orgId, userId);
  return revoked;
}

/** Revoke every session of every user in an org (IdP / security config change). */
export async function revokeOrgSessions(db: DatabasePort, orgId: string): Promise<number> {
  const result = await db.withTenant(
    orgId,
    (tx) => tx.run("UPDATE sessions SET revoked_at = ? WHERE org_id = ? AND revoked_at IS NULL", [Date.now(), orgId]),
    { userId: undefined },
  );
  return result.changes;
}
