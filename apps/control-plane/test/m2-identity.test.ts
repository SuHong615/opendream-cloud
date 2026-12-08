// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { devLogin, grantWorkspaceEntitlement, headers, setupHarness, type AuthSession, type TestHarness } from "./helpers/app";

/**
 * P0-M2 enterprise identity & authorization acceptance suite.
 *
 * Covers OIDC domain mapping / JIT, the six-role permission matrix (deny paths), DB sessions,
 * organization switching, teams HTTP API, SCIM provisioning and session revocation triggers.
 */
let harness: TestHarness;
let app: FastifyInstance;

const email = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;
const domain = () => `m2-${crypto.randomUUID().slice(0, 8)}.example`;

function cookieFrom(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? [raw] : [];
  return list.map((item) => item.split(";")[0]!).join("; ");
}

function loginErrorCode(response: { headers: Record<string, unknown> }): string | null {
  const location = typeof response.headers.location === "string" ? response.headers.location : "";
  return new URL(location, "http://localhost").searchParams.get("error");
}

function addVerifiedDomain(orgId: string, customDomain: string): void {
  const now = Date.now();
  harness.ctx.sqlite
    .query("INSERT INTO org_domains (id, org_id, domain, verified_at, verification_token, created_at) VALUES (?, ?, ?, ?, NULL, ?)")
    .run(crypto.randomUUID(), orgId, customDomain, now, now);
}

function setScimOnly(orgId: string, scimOnly: boolean): void {
  const now = Date.now();
  harness.ctx.sqlite
    .query(
      `INSERT INTO org_idp_configs (org_id, issuer, client_id, client_secret_ref, scopes, group_claim, jit_enabled, scim_only, created_at, updated_at)
       VALUES (?, 'https://idp.example', 'client', NULL, 'openid email', 'groups', ?, ?, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET jit_enabled = excluded.jit_enabled, scim_only = excluded.scim_only, updated_at = excluded.updated_at`,
    )
    .run(orgId, scimOnly ? 1 : 0, scimOnly ? 1 : 0, now, now);
}

async function oidcLogin(assertion: { email: string; emailVerified?: boolean; groups?: string[] }, redirect = "/workspaces") {
  const start = await app.inject({ method: "GET", url: `/api/v1/auth/login?redirect=${encodeURIComponent(redirect)}` });
  expect(start.statusCode).toBe(302);
  const state = new URL(String(start.headers.location), "http://localhost").searchParams.get("state")!;
  const params = new URLSearchParams({ state, email: assertion.email });
  if (assertion.emailVerified === false) params.set("email_verified", "false");
  if (assertion.groups) params.set("groups", assertion.groups.join(","));
  const authorize = await app.inject({ method: "GET", url: `/api/v1/auth/mock-authorize?${params.toString()}` });
  expect(authorize.statusCode).toBe(302);
  const callbackUrl = new URL(String(authorize.headers.location));
  return app.inject({ method: "GET", url: `${callbackUrl.pathname}${callbackUrl.search}` });
}

async function invite(orgSession: AuthSession, role: string): Promise<{ email: string; session: AuthSession; membershipId: string }> {
  const address = email(`member-${role}`);
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/organizations/current/members",
    headers: headers(orgSession),
    payload: { email: address, role },
  });
  expect(response.statusCode).toBe(201);
  const session = await devLogin(app, address);
  return { email: address, session, membershipId: (response.json() as { member_id: string }).member_id };
}

async function createScimToken(orgSession: AuthSession): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: `/api/v1/orgs/${orgSession.orgId}/scim-tokens`,
    headers: headers(orgSession),
    payload: { label: "test" },
  });
  expect(response.statusCode).toBe(201);
  return (response.json() as { plaintext: string }).plaintext;
}

function scimHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

beforeAll(async () => {
  harness = await setupHarness({ OIDC_ENABLED: "1", OIDC_MOCK: "1", MOCK_PROVISION_MS: "5" });
  app = harness.app;
});

afterAll(async () => {
  await harness.close();
});

describe("M2 OIDC domain mapping / JIT", () => {
  test("M2-OIDC-01 verified domain + JIT opens viewer + default team, with audit", async () => {
    const admin = await devLogin(app, email("oidc-admin"));
    const tenantDomain = domain();
    addVerifiedDomain(admin.orgId, tenantDomain);
    const address = `jit-${crypto.randomUUID().slice(0, 6)}@${tenantDomain}`;

    const callback = await oidcLogin({ email: address });
    expect(callback.statusCode).toBe(302);
    const cookie = cookieFrom(callback);
    const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie } });
    expect(me.statusCode).toBe(200);
    const body = me.json() as { active_org: { id: string; role: string }; permissions: string[]; user: { email: string } };
    expect(body.user.email).toBe(address);
    expect(body.active_org.id).toBe(admin.orgId);
    expect(body.active_org.role).toBe("viewer");
    expect(body.permissions).toContain("usage.read.self");
    expect(body.permissions).not.toContain("workspace.create");
    expect(body.permissions).not.toContain("audit.read.org");

    const membership = harness.ctx.sqlite
      .query<{ role: string }, [string, string]>("SELECT role FROM memberships WHERE org_id = ? AND user_id = (SELECT id FROM users WHERE email = ?)")
      .get(admin.orgId, address)!;
    expect(membership.role).toBe("viewer");
    const teamCount = harness.ctx.sqlite
      .query<{ c: number }, [string, string]>(
        "SELECT COUNT(*) AS c FROM team_members tm JOIN users u ON u.id = tm.user_id WHERE tm.org_id = ? AND u.email = ?",
      )
      .get(admin.orgId, address)!;
    expect(teamCount.c).toBe(1);

    const audit = await app.inject({ method: "GET", url: "/api/v1/audit-logs?action=auth.jit_provision", headers: { cookie: admin.cookie } });
    expect(audit.statusCode).toBe(200);
    expect((audit.json() as { items: Array<{ action: string }> }).items.some((item) => item.action === "auth.jit_provision")).toBe(true);
  });

  test("M2-OIDC-02 unverified email and unclaimed domain are rejected and audited", async () => {
    const unverified = await oidcLogin({ email: `unverified@${domain()}`, emailVerified: false });
    expect(unverified.statusCode).toBe(302);
    expect(loginErrorCode(unverified)).toBe("email_unverified");
    const unclaimed = await oidcLogin({ email: `nobody@${domain()}` });
    expect(unclaimed.statusCode).toBe(302);
    expect(loginErrorCode(unclaimed)).toBe("domain_not_claimed");
    const admin = await devLogin(app, email("oidc-audit"));
    // Pre-authentication denials have no tenant context; assert the platform audit row directly.
    const deniedRows = harness.ctx.sqlite
      .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'auth.oidc_login' AND outcome = 'denied'")
      .get()!;
    expect(deniedRows.c).toBeGreaterThan(0);
    const audit = await app.inject({ method: "GET", url: "/api/v1/audit-logs?action=auth.oidc_login&outcome=denied", headers: { cookie: admin.cookie } });
    expect(audit.statusCode).toBe(200);
  });

  test("M2-OIDC-03 scim_only disables JIT", async () => {
    const admin = await devLogin(app, email("oidc-scimadmin"));
    const tenantDomain = domain();
    addVerifiedDomain(admin.orgId, tenantDomain);
    setScimOnly(admin.orgId, true);
    const response = await oidcLogin({ email: `scim-only@${tenantDomain}` });
    expect(response.statusCode).toBe(302);
    expect(loginErrorCode(response)).toBe("jit_disabled");
  });

  test("M2-OIDC-04 multi-tenant user cannot auto-login without an org choice", async () => {
    const orgA = await devLogin(app, email("mt-a"));
    const tenantDomain = domain();
    addVerifiedDomain(orgA.orgId, tenantDomain);
    const address = `multi-${crypto.randomUUID().slice(0, 6)}@${tenantDomain}`;
    const inviteA = await app.inject({
      method: "POST",
      url: "/api/v1/organizations/current/members",
      headers: headers(orgA),
      payload: { email: address, role: "builder" },
    });
    expect(inviteA.statusCode).toBe(201);
    const orgB = await devLogin(app, email("mt-b"));
    const inviteB = await app.inject({
      method: "POST",
      url: "/api/v1/organizations/current/members",
      headers: headers(orgB),
      payload: { email: address, role: "viewer" },
    });
    expect(inviteB.statusCode).toBe(201);
    const response = await oidcLogin({ email: address });
    expect(response.statusCode).toBe(302);
    expect(loginErrorCode(response)).toBe("org_selection_required");
  });
});

describe("M2 six-role permission matrix", () => {
  let admin: AuthSession;
  let builder: AuthSession;
  let operator: AuthSession;
  let teamAdmin: AuthSession;
  let auditor: AuthSession;
  let viewer: AuthSession;

  beforeAll(async () => {
    admin = await devLogin(app, email("matrix-admin"));
    builder = (await invite(admin, "builder")).session;
    operator = (await invite(admin, "operator")).session;
    teamAdmin = (await invite(admin, "team_admin")).session;
    auditor = (await invite(admin, "auditor")).session;
    viewer = (await invite(admin, "viewer")).session;
    await grantWorkspaceEntitlement(harness.ctx, admin);
  });

  test("M2-ROLE-00 /me permissions exactly match the shared matrix for all six roles", async () => {
    const { ROLE_PERMISSIONS } = await import("../src/lib/permissions");
    const sessions = { org_admin: admin, team_admin: teamAdmin, builder, operator, viewer, auditor };
    for (const [role, session] of Object.entries(sessions)) {
      const response = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: session.cookie } });
      expect(response.statusCode).toBe(200);
      const body = response.json() as { permissions: string[]; active_role: string; roles_allowed: string[] };
      expect(body.active_role).toBe(role);
      expect(body.roles_allowed).toEqual(["org_admin", "team_admin", "builder", "operator", "viewer", "auditor"]);
      expect([...body.permissions].sort()).toEqual([...ROLE_PERMISSIONS[role as keyof typeof ROLE_PERMISSIONS]].sort());
    }
  });

  test("M2-ROLE-01 builder may edit prompts but cannot publish or touch credentials", async () => {
    const prompt = await app.inject({
      method: "POST",
      url: "/api/v1/prompts",
      headers: headers(builder),
      payload: { name: "builder draft", content: "hello" },
    });
    expect(prompt.statusCode).toBe(201);
    const publish = await app.inject({ method: "POST", url: "/api/v1/mcp-servers/s1/publish", headers: headers(builder), payload: {} });
    expect(publish.statusCode).toBe(403);
    const provider = await app.inject({
      method: "POST",
      url: "/api/v1/model-providers",
      headers: headers(builder),
      payload: { name: "builder-provider", kind: "openai_compatible", base_url: "https://example.com/v1" },
    });
    expect(provider.statusCode).toBe(403);
    const credential = await app.inject({
      method: "POST",
      url: "/api/v1/credentials",
      headers: headers(builder),
      payload: { name: "k", env_key: "BUILDER_KEY", value: "v" },
    });
    expect(credential.statusCode).toBe(403);
  });

  test("M2-ROLE-02 operator may publish but cannot edit prompts/source or model credentials", async () => {
    const publish = await app.inject({ method: "POST", url: "/api/v1/mcp-servers/s1/publish", headers: headers(operator), payload: {} });
    // Permission passes; the upstream hub is unavailable in unit tests -> 502, never 403.
    expect(publish.statusCode).not.toBe(403);
    const prompt = await app.inject({
      method: "POST",
      url: "/api/v1/prompts",
      headers: headers(operator),
      payload: { name: "operator edit", content: "nope" },
    });
    expect(prompt.statusCode).toBe(403);
    const provider = await app.inject({
      method: "POST",
      url: "/api/v1/model-providers",
      headers: headers(operator),
      payload: { name: "op-provider", kind: "openai_compatible", base_url: "https://example.com/v1" },
    });
    expect(provider.statusCode).toBe(403);
    const credential = await app.inject({
      method: "POST",
      url: "/api/v1/credentials",
      headers: headers(operator),
      payload: { name: "op", env_key: "OP_KEY", value: "v" },
    });
    expect(credential.statusCode).toBe(403);
    const policy = await app.inject({
      method: "POST",
      url: "/api/v1/model-policies",
      headers: headers(operator),
      payload: { name: "op policy", rules: [] },
    });
    expect(policy.statusCode).toBe(403);
  });

  test("M2-ROLE-03 team_admin cannot change IdP / SCIM tokens or org credentials", async () => {
    const idp = await app.inject({
      method: "PUT",
      url: `/api/v1/orgs/${admin.orgId}/idp`,
      headers: headers(teamAdmin),
      payload: { issuer: "https://idp.example", client_id: "c" },
    });
    expect(idp.statusCode).toBe(403);
    const scim = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${admin.orgId}/scim-tokens`,
      headers: headers(teamAdmin),
      payload: { label: "nope" },
    });
    expect(scim.statusCode).toBe(403);
    const credential = await app.inject({
      method: "POST",
      url: "/api/v1/credentials",
      headers: headers(teamAdmin),
      payload: { name: "tm", env_key: "TM_KEY", value: "v" },
    });
    expect(credential.statusCode).toBe(403);
  });

  test("M2-ROLE-04 auditor can read audit and workspace metadata only", async () => {
    const workspace = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: headers(admin),
      payload: { display_name: "auditor-read" },
    });
    expect([200, 202]).toContain(workspace.statusCode);
    const workspaceId = (workspace.json() as { id: string }).id;
    const get = await app.inject({ method: "GET", url: `/api/v1/workspaces/${workspaceId}`, headers: { cookie: auditor.cookie } });
    expect(get.statusCode).toBe(200);
    const metadata = get.json() as { host?: string; url?: string; resources?: unknown };
    expect(metadata.host).toBeUndefined();
    expect(metadata.url).toBeUndefined();
    expect(metadata.resources).toBeUndefined();
    const audit = await app.inject({ method: "GET", url: "/api/v1/audit-logs", headers: { cookie: auditor.cookie } });
    expect(audit.statusCode).toBe(200);
    const usage = await app.inject({ method: "GET", url: "/api/v1/usage", headers: { cookie: auditor.cookie } });
    expect(usage.statusCode).toBe(200);
  });

  test("M2-ROLE-05 viewer is read-only", async () => {
    const prompts = await app.inject({ method: "GET", url: "/api/v1/prompts", headers: { cookie: viewer.cookie } });
    expect(prompts.statusCode).toBe(200);
    const write = await app.inject({
      method: "POST",
      url: "/api/v1/prompts",
      headers: headers(viewer),
      payload: { name: "viewer", content: "x" },
    });
    expect(write.statusCode).toBe(403);
  });
});

describe("M2 sessions / switch / revocation", () => {
  test("M2-SESSION-01 logout?all=1 revokes every session of the user", async () => {
    const address = email("logout-all");
    const first = await devLogin(app, address);
    const second = await devLogin(app, address);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: second.cookie } })).statusCode).toBe(200);
    const logout = await app.inject({ method: "POST", url: "/api/v1/auth/logout?all=1", headers: headers(first) });
    expect(logout.statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: first.cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: second.cookie } })).statusCode).toBe(401);
    const rows = harness.ctx.sqlite
      .query<{ c: number }, [string]>("SELECT COUNT(*) AS c FROM sessions WHERE user_id = ? AND revoked_at IS NULL")
      .get(first.userId)!;
    expect(rows.c).toBe(0);
  });

  test("M2-SESSION-02 org switch reissues a session and revokes the old one", async () => {
    const session = await devLogin(app, email("switch"));
    const created = await app.inject({ method: "POST", url: "/api/v1/orgs", headers: headers(session), payload: { name: "Second Org" } });
    expect(created.statusCode).toBe(201);
    const targetOrgId = (created.json() as { id: string }).id;
    const switched = await app.inject({
      method: "POST",
      url: `/api/v1/auth/orgs/${targetOrgId}/switch`,
      headers: headers(session),
    });
    expect(switched.statusCode).toBe(200);
    expect((switched.json() as { org: { id: string; role: string } }).org.role).toBe("org_admin");
    const newCookie = cookieFrom(switched);
    const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: newCookie } });
    expect(me.statusCode).toBe(200);
    expect((me.json() as { active_org: { id: string } }).active_org.id).toBe(targetOrgId);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: session.cookie } })).statusCode).toBe(401);
    const notMember = await app.inject({
      method: "POST",
      url: `/api/v1/auth/orgs/${crypto.randomUUID()}/switch`,
      headers: headers({ ...session, cookie: newCookie, csrf: (switched.json() as { csrf_token: string }).csrf_token }),
    });
    expect(notMember.statusCode).toBe(404);
  });

  test("M2-SESSION-03 role change and IdP change revoke sessions", async () => {
    const admin = await devLogin(app, email("revoke-admin"));
    const member = await invite(admin, "builder");
    const memberMembership = harness.ctx.sqlite
      .query<{ id: string }, [string]>("SELECT id FROM memberships WHERE user_id = ?")
      .get(member.session.userId)!;
    const downgrade = await app.inject({
      method: "PATCH",
      url: `/api/v1/organizations/current/members/${memberMembership.id}`,
      headers: headers(admin),
      payload: { role: "viewer" },
    });
    expect(downgrade.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: member.session.cookie } })).statusCode).toBe(401);

    const idp = await app.inject({
      method: "PUT",
      url: `/api/v1/orgs/${admin.orgId}/idp`,
      headers: headers(admin),
      payload: { issuer: "https://idp.example", client_id: "client", jit_enabled: true },
    });
    expect(idp.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: admin.cookie } })).statusCode).toBe(401);
  });
});

describe("M2 teams HTTP API", () => {
  test("M2-TEAM-01 CRUD, membership, default-team protection and team_admin scope", async () => {
    const admin = await devLogin(app, email("team-admin"));
    const member = await invite(admin, "builder");
    const teamAdmin = (await invite(admin, "team_admin")).session;

    const created = await app.inject({ method: "POST", url: "/api/v1/teams", headers: headers(admin), payload: { name: "Platform" } });
    expect(created.statusCode).toBe(201);
    const teamId = (created.json() as { id: string }).id;
    const added = await app.inject({
      method: "POST",
      url: `/api/v1/teams/${teamId}/members`,
      headers: headers(admin),
      payload: { email: member.email, role: "member" },
    });
    expect(added.statusCode).toBe(201);
    const members = await app.inject({ method: "GET", url: `/api/v1/teams/${teamId}/members`, headers: { cookie: admin.cookie } });
    expect(members.statusCode).toBe(200);
    expect((members.json() as { items: Array<{ email: string }> }).items.some((item) => item.email === member.email)).toBe(true);
    const patched = await app.inject({
      method: "PATCH",
      url: `/api/v1/teams/${teamId}`,
      headers: headers(admin),
      payload: { description: "core" },
    });
    expect(patched.statusCode).toBe(200);

    const defaultTeam = harness.ctx.sqlite
      .query<{ id: string }, [string]>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE")
      .get(admin.orgId)!;
    const deleteDefault = await app.inject({ method: "DELETE", url: `/api/v1/teams/${defaultTeam.id}`, headers: headers(admin) });
    expect(deleteDefault.statusCode).toBe(409);

    // team_admin can manage own team but not an unrelated one.
    const own = await app.inject({ method: "POST", url: "/api/v1/teams", headers: headers(teamAdmin), payload: { name: "Own Team" } });
    expect(own.statusCode).toBe(201);
    const ownId = (own.json() as { id: string }).id;
    const ownPatch = await app.inject({ method: "PATCH", url: `/api/v1/teams/${ownId}`, headers: headers(teamAdmin), payload: { name: "Own Team 2" } });
    expect(ownPatch.statusCode).toBe(200);
    const otherPatch = await app.inject({ method: "PATCH", url: `/api/v1/teams/${teamId}`, headers: headers(teamAdmin), payload: { name: "hijack" } });
    expect(otherPatch.statusCode).toBe(403);
  });
});

describe("M2 SCIM v2", () => {
  test("M2-SCIM-01 token auth, Users create/list, Groups create/patch, deactivation transaction", async () => {
    const admin = await devLogin(app, email("scim-admin"));
    const token = await createScimToken(admin);

    const config = await app.inject({ method: "GET", url: "/scim/v2/ServiceProviderConfig", headers: scimHeaders(token) });
    expect(config.statusCode).toBe(200);
    expect((config.json() as { patch: { supported: boolean } }).patch.supported).toBe(true);
    const badToken = await app.inject({ method: "GET", url: "/scim/v2/Users", headers: scimHeaders("ocs_bad_000") });
    expect(badToken.statusCode).toBe(401);

    const created = await app.inject({
      method: "POST",
      url: "/scim/v2/Users",
      headers: { ...scimHeaders(token), "content-type": "application/json" },
      payload: { userName: `scim-${crypto.randomUUID().slice(0, 6)}@example.com`, displayName: "SCIM User", roles: [{ value: "builder" }] },
    });
    expect(created.statusCode).toBe(201);
    const scimUser = created.json() as { id: string; userName: string; active: boolean; roles: Array<{ value: string }> };
    expect(scimUser.roles[0]!.value).toBe("builder");
    const list = await app.inject({ method: "GET", url: `/scim/v2/Users?filter=${encodeURIComponent(`userName eq "${scimUser.userName}"`)}`, headers: scimHeaders(token) });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { totalResults: number }).totalResults).toBe(1);

    // Group -> team and group -> role mapping.
    const mapping = await app.inject({
      method: "PUT",
      url: `/api/v1/orgs/${admin.orgId}/group-role-map/engineering`,
      headers: headers(admin),
      payload: { role: "viewer" },
    });
    expect(mapping.statusCode).toBe(200);
    const group = await app.inject({
      method: "POST",
      url: "/scim/v2/Groups",
      headers: { ...scimHeaders(token), "content-type": "application/json" },
      payload: { displayName: "engineering", members: [{ value: scimUser.id }] },
    });
    expect(group.statusCode).toBe(201);
    const groupId = (group.json() as { id: string }).id;
    let membershipRole = harness.ctx.sqlite
      .query<{ role: string }, [string, string]>("SELECT role FROM memberships WHERE org_id = ? AND user_id = ?")
      .get(admin.orgId, scimUser.id)!;
    expect(membershipRole.role).toBe("viewer");

    await app.inject({
      method: "PUT",
      url: `/api/v1/orgs/${admin.orgId}/group-role-map/engineering`,
      headers: headers(admin),
      payload: { role: "builder" },
    });
    const patchedGroup = await app.inject({
      method: "PATCH",
      url: `/scim/v2/Groups/${groupId}`,
      headers: { ...scimHeaders(token), "content-type": "application/json" },
      payload: { Operations: [{ op: "add", path: "members", value: [{ value: scimUser.id }] }] },
    });
    expect(patchedGroup.statusCode).toBe(200);
    membershipRole = harness.ctx.sqlite
      .query<{ role: string }, [string, string]>("SELECT role FROM memberships WHERE org_id = ? AND user_id = ?")
      .get(admin.orgId, scimUser.id)!;
    expect(membershipRole.role).toBe("builder");

    // A live session and API key for the SCIM user.
    const userSession = await devLogin(app, scimUser.userName);
    const apiKey = await app.inject({ method: "POST", url: "/api/v1/api-keys", headers: headers(userSession), payload: { name: "scim-key" } });
    expect(apiKey.statusCode).toBe(201);

    const deactivated = await app.inject({
      method: "PATCH",
      url: `/scim/v2/Users/${scimUser.id}`,
      headers: { ...scimHeaders(token), "content-type": "application/json" },
      payload: { Operations: [{ op: "replace", path: "active", value: false }] },
    });
    expect(deactivated.statusCode).toBe(200);
    expect((deactivated.json() as { active: boolean }).active).toBe(false);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: userSession.cookie } })).statusCode).toBe(401);

    const state = harness.ctx.sqlite
      .query<{ mstatus: string; srevoked: number; krevoked: number; teams: number }, [string, string, string, string, string, string, string, string]>(
        `SELECT m.status AS mstatus,
                (SELECT COUNT(*) FROM sessions WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL) AS srevoked,
                (SELECT COUNT(*) FROM api_keys WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL) AS krevoked,
                (SELECT COUNT(*) FROM team_members WHERE org_id = ? AND user_id = ?) AS teams
           FROM memberships m WHERE m.org_id = ? AND m.user_id = ?`,
      )
      .get(admin.orgId, scimUser.id, admin.orgId, scimUser.id, admin.orgId, scimUser.id, admin.orgId, scimUser.id)!;
    expect(state.mstatus).toBe("inactive");
    expect(state.srevoked).toBe(0);
    expect(state.krevoked).toBe(0);
    expect(state.teams).toBe(0);

    // DELETE is idempotent deactivation and the audit trail records every SCIM call.
    const deleted = await app.inject({ method: "DELETE", url: `/scim/v2/Users/${scimUser.id}`, headers: scimHeaders(token) });
    expect(deleted.statusCode).toBe(204);
    const audit = await app.inject({ method: "GET", url: "/api/v1/audit-logs?action=scim.get", headers: { cookie: admin.cookie } });
    expect(audit.statusCode).toBe(200);
    expect((audit.json() as { items: unknown[] }).items.length).toBeGreaterThan(0);
  });

  test("M2-SCIM-02 revoked SCIM token is rejected", async () => {
    const admin = await devLogin(app, email("scim-revoke"));
    const created = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${admin.orgId}/scim-tokens`,
      headers: headers(admin),
      payload: { label: "revoke-me" },
    });
    const tokenId = (created.json() as { id: string }).id;
    const plaintext = (created.json() as { plaintext: string }).plaintext;
    const before = await app.inject({ method: "GET", url: "/scim/v2/Users", headers: scimHeaders(plaintext) });
    expect(before.statusCode).toBe(200);
    const revoke = await app.inject({ method: "DELETE", url: `/api/v1/orgs/${admin.orgId}/scim-tokens/${tokenId}`, headers: headers(admin) });
    expect(revoke.statusCode).toBe(204);
    const after = await app.inject({ method: "GET", url: "/scim/v2/Users", headers: scimHeaders(plaintext) });
    expect(after.statusCode).toBe(401);
  });
});

describe("M2 permission matrix database catalogue", () => {
  test("DB role_permissions equals the static matrix for all six roles", async () => {
    const { ROLE_PERMISSIONS } = await import("../src/lib/permissions");
    for (const [role, expected] of Object.entries(ROLE_PERMISSIONS)) {
      const rows = harness.ctx.sqlite
        .query<{ permission: string }, [string]>(
          "SELECT rp.permission FROM roles r JOIN role_permissions rp ON rp.role_id = r.id WHERE r.org_id IS NULL AND r.key = ? ORDER BY rp.permission",
        )
        .all(role);
      expect(rows.map((row) => row.permission).sort()).toEqual([...expected].sort());
    }
  });
});
