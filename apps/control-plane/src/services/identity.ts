// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { DatabasePort } from "../db/port";
import type { AppContext } from "../context";
import type { UserRecord, MembershipRecord } from "./auth";
import { canonicalRole, type TenantRole } from "../lib/permissions";
import { randomId } from "../lib/crypto";
import { decryptSecret, secretKeyFor } from "../lib/secret-box";
import { ApiError } from "../lib/errors";

/**
 * Enterprise identity resolution (P0-M2).
 *
 * OIDC is the only browser login entry. A login is accepted only when:
 *   1. the IdP asserts a verified email;
 *   2. the email domain is a *verified* `org_domains` claim on exactly one active tenant;
 *   3. the user already has an active membership, or JIT is enabled (and not `scim_only`).
 * JIT always opens the lowest role (`viewer`) and joins the org default team.
 *
 * Before `app.org_id` is known, domain and email lookups go through SECURITY DEFINER helpers
 * (PostgreSQL) so identity rows are not globally readable by the request role.
 */

export interface UserIdentity {
  id: string;
  email: string;
  display_name: string;
  status: string;
  created_at: number;
}

export interface OidcAssertion {
  email: string;
  emailVerified: boolean;
  groups: string[];
  hd?: string | null;
}

export interface IdpConfig {
  orgId: string;
  issuer: string;
  clientId: string;
  clientSecretRef: string | null;
  scopes: string;
  groupClaim: string;
  jitEnabled: boolean;
  scimOnly: boolean;
}

export class IdentityRejection extends Error {
  constructor(
    readonly reason: string,
    message: string,
    readonly status = 403,
    readonly orgId?: string,
  ) {
    super(message);
    this.name = "IdentityRejection";
  }
}

function isPostgres(db: DatabasePort): boolean {
  return db.dialect === "postgres";
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function emailDomain(email: string): string | undefined {
  const at = normalizeEmail(email).lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return undefined;
  return normalizeEmail(email).slice(at + 1);
}

export async function findUserByEmail(db: DatabasePort, email: string): Promise<UserIdentity | undefined> {
  const normalized = normalizeEmail(email);
  if (isPostgres(db)) {
    const row = await db.get<UserIdentity>("SELECT id, email, display_name, status, created_at FROM app_find_user_by_email(?)", [
      normalized,
    ]);
    return row ?? undefined;
  }
  const row = await db.get<UserIdentity>("SELECT id, email, display_name, status, created_at FROM users WHERE email = ?", [normalized]);
  return row ?? undefined;
}

/** Idempotent global-identity creation (JIT / SCIM / invitation). */
export async function ensureUser(
  db: DatabasePort,
  input: { id?: string; email: string; displayName?: string; now?: number },
): Promise<string> {
  const id = input.id ?? randomId();
  const email = normalizeEmail(input.email);
  const displayName = input.displayName?.trim() || email.split("@")[0] || "User";
  const now = input.now ?? Date.now();
  if (isPostgres(db)) {
    const row = await db.get<{ id: string }>("SELECT app_ensure_user(?, ?, ?, ?) AS id", [id, email, displayName, now]);
    if (!row?.id) throw new ApiError({ code: "internal_error", message: "user provisioning failed" });
    return row.id;
  }
  const row = await db.get<{ id: string }>(
    `INSERT INTO users (id, email, display_name, locale, status, created_at)
     VALUES (?, ?, ?, 'zh-CN', 'active', ?)
     ON CONFLICT(email) DO UPDATE SET email = excluded.email
     RETURNING id`,
    [id, email, displayName, now],
  );
  if (!row?.id) throw new ApiError({ code: "internal_error", message: "user provisioning failed" });
  return row.id;
}

export interface ResolvedDomain {
  orgId: string;
  domain: string;
  verifiedAt: number;
}

/** Verified email-domain -> tenant. Uses the SECURITY DEFINER helper before the org is known. */
export async function resolveOrgByDomain(db: DatabasePort, domain: string): Promise<ResolvedDomain[]> {
  const normalized = domain.trim().toLowerCase();
  const rows = isPostgres(db)
    ? await db.all<{ org_id: string; domain: string; verified_at: number }>(
        "SELECT org_id, domain, verified_at FROM app_resolve_org_by_domain(?)",
        [normalized],
      )
    : await db.all<{ org_id: string; domain: string; verified_at: number }>(
        `SELECT d.org_id, d.domain, d.verified_at
           FROM org_domains d JOIN orgs o ON o.id = d.org_id
          WHERE lower(d.domain) = ? AND d.verified_at IS NOT NULL AND o.status = 'active'`,
        [normalized],
      );
  return rows.map((row) => ({ orgId: row.org_id, domain: row.domain, verifiedAt: row.verified_at }));
}

export async function listActiveMemberships(db: DatabasePort, userId: string): Promise<MembershipRecord[]> {
  return db.runWithScope({ userId }, () =>
    db.all<MembershipRecord>(
      "SELECT org_id, role FROM memberships WHERE user_id = ? AND status = 'active' ORDER BY created_at",
      [userId],
    ),
  );
}

export async function getMembership(
  db: DatabasePort,
  orgId: string,
  userId: string,
): Promise<(MembershipRecord & { id: string; status: string }) | undefined> {
  const row = await db.withTenant(
    orgId,
    (tx) =>
      tx.get<MembershipRecord & { id: string; status: string }>(
        "SELECT id, org_id, role, status FROM memberships WHERE org_id = ? AND user_id = ?",
        [orgId, userId],
      ),
    { userId },
  );
  return row ?? undefined;
}

interface IdpConfigRow {
  org_id: string;
  issuer: string;
  client_id: string;
  client_secret_ref: string | null;
  scopes: string;
  group_claim: string;
  jit_enabled: boolean | number;
  scim_only: boolean | number;
}

export async function getIdpConfig(ctx: AppContext, orgId: string): Promise<IdpConfig | undefined> {
  const row = await ctx.dbPort.withTenant(
    orgId,
    (tx) => tx.get<IdpConfigRow>("SELECT * FROM org_idp_configs WHERE org_id = ?", [orgId]),
    { userId: undefined },
  );
  if (!row) return undefined;
  return {
    orgId: row.org_id,
    issuer: row.issuer,
    clientId: row.client_id,
    clientSecretRef: row.client_secret_ref,
    scopes: row.scopes,
    groupClaim: row.group_claim,
    jitEnabled: Boolean(row.jit_enabled),
    scimOnly: Boolean(row.scim_only),
  };
}

/** Secret-box aware client-secret read: `v1.` payloads are decrypted, other values are refs. */
export function resolveClientSecret(env: AppContext["env"], ref: string | null): string | undefined {
  if (!ref) return undefined;
  if (ref.startsWith("v1.")) return decryptSecret(secretKeyFor(env), ref) ?? undefined;
  return ref;
}

export function teamRoleForOrgRole(role: string): "team_admin" | "member" | "viewer" {
  const canonical = canonicalRole(role);
  if (canonical === "org_admin" || canonical === "team_admin") return "team_admin";
  if (canonical === "viewer" || canonical === "auditor") return "viewer";
  return "member";
}

export async function ensureDefaultTeam(db: DatabasePort, orgId: string, now = Date.now()): Promise<string> {
  const existing = await db.withTenant(
    orgId,
    (tx) => tx.get<{ id: string }>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE LIMIT 1", [orgId]),
    { userId: undefined },
  );
  if (existing) return existing.id;
  const teamId = randomId();
  await db.withTenant(
    orgId,
    (tx) =>
      tx.run(
        "INSERT INTO teams (id, org_id, slug, name, description, is_default, created_at, updated_at) VALUES (?, ?, 'default', 'Default', 'Default team', TRUE, ?, ?)",
        [teamId, orgId, now, now],
      ),
    { userId: undefined },
  );
  return teamId;
}

async function enrollDefaultTeam(db: DatabasePort, orgId: string, userId: string, role: string): Promise<void> {
  const teamId = await ensureDefaultTeam(db, orgId);
  await db.withTenant(
    orgId,
    (tx) =>
      tx.run(
        `INSERT INTO team_members (id, org_id, team_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (team_id, user_id) DO NOTHING`,
        [randomId(), orgId, teamId, userId, teamRoleForOrgRole(role), Date.now()],
      ),
    { userId },
  );
}

export interface OidcIdentityResult {
  user: UserIdentity;
  org: { id: string; slug: string; name: string };
  role: TenantRole;
  jitProvisioned: boolean;
}

function orgSummary(db: DatabasePort, orgId: string, userId: string): Promise<{ id: string; slug: string; name: string }> {
  return db
    .withTenant(
      orgId,
      async (tx) => {
        const org = await tx.get<{ id: string; slug: string; name: string }>("SELECT id, slug, name FROM orgs WHERE id = ?", [orgId]);
        if (!org) throw new ApiError({ code: "internal_error", message: "organization missing" });
        return org;
      },
      { userId },
    )
    .then((org) => org);
}

/**
 * Resolve an OIDC assertion to a tenant + user. Throws `IdentityRejection` for every condition
 * that must not auto-provision. The caller audits success (including `auth.jit_provision`) and
 * every rejection.
 */
export async function authenticateOidcIdentity(
  ctx: AppContext,
  assertion: OidcAssertion,
  hint: { orgId?: string } = {},
): Promise<OidcIdentityResult> {
  const email = normalizeEmail(assertion.email ?? "");
  const domain = emailDomain(email);
  if (!email || !domain) throw new IdentityRejection("email_missing", "OIDC user has no email", 400);
  if (!assertion.emailVerified) {
    throw new IdentityRejection("email_unverified", "OIDC email is not verified", 403);
  }
  if (assertion.hd && normalizeEmail(assertion.hd) !== domain) {
    throw new IdentityRejection("hd_mismatch", "OIDC hosted domain does not match the email domain", 403);
  }
  const domains = await resolveOrgByDomain(ctx.dbPort, domain);
  if (domains.length === 0) {
    throw new IdentityRejection("domain_not_claimed", "email domain is not a verified tenant domain", 403);
  }
  if (domains.length > 1) {
    throw new IdentityRejection("org_selection_required", "email domain maps to multiple tenants; contact your administrator", 409);
  }
  const matched = domains[0]!;
  if (hint.orgId && hint.orgId !== matched.orgId) {
    throw new IdentityRejection("org_hint_mismatch", "requested organization does not own this email domain", 403, matched.orgId);
  }
  const orgId = matched.orgId;
  const config = await getIdpConfig(ctx, orgId);
  const jitEnabled = config ? config.jitEnabled : true;
  const scimOnly = config ? config.scimOnly : false;

  const user = await findUserByEmail(ctx.dbPort, email);
  if (user) {
    const memberships = await listActiveMemberships(ctx.dbPort, user.id);
    // A user with several tenants must pick one explicitly; never guess a session org.
    if (memberships.length > 1 && hint.orgId === undefined) {
      throw new IdentityRejection(
        "org_selection_required",
        "user belongs to multiple organizations; choose one to continue",
        409,
        orgId,
      );
    }
    const membership = await getMembership(ctx.dbPort, orgId, user.id);
    if (membership) {
      if (membership.status !== "active") {
        throw new IdentityRejection("membership_inactive", "membership is not active", 403, orgId);
      }
      if (user.status !== "active") throw new IdentityRejection("account_inactive", "account is not active", 403, orgId);
      await ctx.dbPort.withTenant(orgId, (tx) => tx.run("UPDATE users SET last_login_at = ? WHERE id = ?", [Date.now(), user.id]), {
        userId: user.id,
      });
      return {
        user,
        org: await orgSummary(ctx.dbPort, orgId, user.id),
        role: canonicalRole(membership.role) ?? "viewer",
        jitProvisioned: false,
      };
    }
    if (!jitEnabled || scimOnly) {
      throw new IdentityRejection("jit_disabled", "JIT provisioning is disabled for this organization", 403, orgId);
    }
    if (user.status !== "active") throw new IdentityRejection("account_inactive", "account is not active", 403, orgId);
  } else if (!jitEnabled || scimOnly) {
    throw new IdentityRejection("jit_disabled", "unknown user cannot be JIT-provisioned for this organization", 403, orgId);
  }

  const now = Date.now();
  const userId = user?.id ?? randomId();
  let resolvedUserId = userId;
  await ctx.dbPort.withTenant(
    orgId,
    async (tx) => {
      resolvedUserId = await ensureUser(tx, { id: userId, email, displayName: email.split("@")[0], now });
      await tx.run(
        "INSERT INTO memberships (id, org_id, user_id, role, status, joined_at, created_at) VALUES (?, ?, ?, 'viewer', 'active', ?, ?)",
        [randomId(), orgId, resolvedUserId, now, now],
      );
      await tx.run("UPDATE users SET last_login_at = ? WHERE id = ?", [now, resolvedUserId]);
    },
    { userId },
  );
  await enrollDefaultTeam(ctx.dbPort, orgId, resolvedUserId, "viewer");
  const provisionedUser = await ctx.dbPort.withTenant(
    orgId,
    (tx) => tx.get<UserIdentity>("SELECT id, email, display_name, status, created_at FROM users WHERE id = ?", [resolvedUserId]),
    { userId: resolvedUserId },
  );
  if (!provisionedUser) throw new ApiError({ code: "internal_error", message: "user provisioning failed" });
  return {
    user: provisionedUser,
    org: await orgSummary(ctx.dbPort, orgId, resolvedUserId),
    role: "viewer",
    jitProvisioned: true,
  };
}
