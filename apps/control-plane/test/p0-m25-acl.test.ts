// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { devLogin, grantWorkspaceEntitlement, headers, setupHarness, type AuthSession, type TestHarness } from "./helpers/app";
import { insertWorkspaceRow } from "../src/services/workspaces";
import { ROLE_PERMISSIONS, TENANT_ROLES } from "../src/lib/permissions";

/**
 * P0-M2.5 acceptance matrix: Team ACL, team_id attribution, usage ingest and SCIM secrecy.
 */
let harness: TestHarness;
let app: FastifyInstance;
let admin: AuthSession;
let teamAdmin: AuthSession;
let operator: AuthSession;
let builder: AuthSession;
let viewer: AuthSession;
let auditor: AuthSession;
let otherTeamBuilder: AuthSession;
let otherTenant: AuthSession;
let defaultTeam: string;
let otherTeam: string;
let teamAWorkspace: string;
let teamBWorkspace: string;
let viewerWorkspace: string;
let otherOrgWorkspace: string;

const email = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;
const uuid = () => crypto.randomUUID();

async function invite(orgAdmin: AuthSession, role?: string): Promise<{ session: AuthSession; memberId: string }> {
  const address = email(`p025-${role ?? "default"}`);
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/organizations/current/members",
    headers: headers(orgAdmin),
    payload: role ? { email: address, role } : { email: address },
  });
  if (response.statusCode !== 201) throw new Error(`invite failed: ${response.statusCode} ${response.body}`);
  return {
    session: await devLogin(app, address),
    memberId: (response.json() as { member_id: string }).member_id,
  };
}

async function createRow(input: {
  orgId: string;
  ownerUserId: string;
  teamId: string;
  displayName: string;
  host: string;
}): Promise<string> {
  const id = uuid();
  await insertWorkspaceRow(harness.ctx.dbPort, {
    id,
    orgId: input.orgId,
    ownerUserId: input.ownerUserId,
    teamId: input.teamId,
    displayName: input.displayName,
    host: input.host,
    now: Date.now(),
  });
  return id;
}

async function listWorkspaceIds(session: AuthSession): Promise<string[]> {
  const response = await app.inject({
    method: "GET",
    url: "/api/v1/workspaces",
    headers: { cookie: session.cookie },
  });
  expect(response.statusCode).toBe(200);
  return (response.json() as { items: Array<{ id: string }> }).items.map((item) => item.id);
}

beforeAll(async () => {
  harness = await setupHarness({ USAGE_INGEST_TOKEN: "p025-ingest-secret", MOCK_PROVISION_MS: "10" });
  app = harness.app;

  admin = await devLogin(app, email("p025-admin"));
  const teamsResponse = await app.inject({
    method: "GET",
    url: "/api/v1/teams",
    headers: { cookie: admin.cookie },
  });
  expect(teamsResponse.statusCode).toBe(200);
  defaultTeam = (teamsResponse.json() as { items: Array<{ id: string; is_default: boolean }> }).items.find(
    (team) => team.is_default,
  )!.id;

  const createTeamResponse = await app.inject({
    method: "POST",
    url: "/api/v1/teams",
    headers: headers(admin),
    payload: { name: "Team B", slug: `team-b-${crypto.randomUUID().slice(0, 8)}` },
  });
  expect(createTeamResponse.statusCode).toBe(201);
  otherTeam = (createTeamResponse.json() as { id: string }).id;

  // This suite predates M4b runtime admission and creates several fixtures directly. Raise
  // runtime limits so its team-attribution assertions are not masked by the new quota gate.
  await harness.ctx.dbPort.withTenant(admin.orgId, async (tx) => {
    await tx.run(
      `INSERT INTO org_quotas (org_id, vcpu, memory_mb, pvc_count, storage_gb, updated_at)
       VALUES (?, 128, 262144, 64, 640, ?)
       ON CONFLICT(org_id) DO UPDATE SET vcpu = excluded.vcpu, memory_mb = excluded.memory_mb,
         pvc_count = excluded.pvc_count, storage_gb = excluded.storage_gb, updated_at = excluded.updated_at`,
      [admin.orgId, Date.now()],
    );
    for (const teamId of [defaultTeam, otherTeam]) {
      await tx.run(
        `INSERT INTO team_quotas (team_id, org_id, vcpu, memory_mb, pvc_count, storage_gb, updated_at)
         VALUES (?, ?, 128, 262144, 64, 640, ?)
         ON CONFLICT(team_id) DO UPDATE SET vcpu = excluded.vcpu, memory_mb = excluded.memory_mb,
           pvc_count = excluded.pvc_count, storage_gb = excluded.storage_gb, updated_at = excluded.updated_at`,
        [teamId, admin.orgId, Date.now()],
      );
    }
  });

  teamAdmin = (await invite(admin, "team_admin")).session;
  operator = (await invite(admin, "operator")).session;
  builder = (await invite(admin, "builder")).session;
  viewer = (await invite(admin, "viewer")).session;
  auditor = (await invite(admin, "auditor")).session;
  otherTeamBuilder = (await invite(admin, "builder")).session;

  const addToOtherTeam = await app.inject({
    method: "POST",
    url: `/api/v1/teams/${otherTeam}/members`,
    headers: headers(admin),
    payload: { user_id: otherTeamBuilder.userId, role: "member" },
  });
  expect(addToOtherTeam.statusCode).toBe(201);
  const removeFromDefault = await app.inject({
    method: "DELETE",
    url: `/api/v1/teams/${defaultTeam}/members/${otherTeamBuilder.userId}`,
    headers: headers(admin),
  });
  expect(removeFromDefault.statusCode).toBe(204);

  teamAWorkspace = await createRow({
    orgId: admin.orgId,
    ownerUserId: builder.userId,
    teamId: defaultTeam,
    displayName: "Team A builder workspace",
    host: `team-a-${uuid().slice(0, 8)}.example.test`,
  });
  viewerWorkspace = await createRow({
    orgId: admin.orgId,
    ownerUserId: viewer.userId,
    teamId: defaultTeam,
    displayName: "Team A viewer workspace",
    host: `viewer-${uuid().slice(0, 8)}.example.test`,
  });
  teamBWorkspace = await createRow({
    orgId: admin.orgId,
    ownerUserId: otherTeamBuilder.userId,
    teamId: otherTeam,
    displayName: "Team B workspace",
    host: `team-b-${uuid().slice(0, 8)}.example.test`,
  });

  otherTenant = await devLogin(app, email("p025-other-tenant"));
  const otherTeams = await app.inject({
    method: "GET",
    url: "/api/v1/teams",
    headers: { cookie: otherTenant.cookie },
  });
  const otherDefault = (otherTeams.json() as { items: Array<{ id: string; is_default: boolean }> }).items.find(
    (team) => team.is_default,
  )!.id;
  otherOrgWorkspace = await createRow({
    orgId: otherTenant.orgId,
    ownerUserId: otherTenant.userId,
    teamId: otherDefault,
    displayName: "Other tenant workspace",
    host: `other-${uuid().slice(0, 8)}.example.test`,
  });
});

afterAll(async () => {
  await harness.close();
});

describe("P0-M2.5 role and identity contract", () => {
  test("role matrix exposes exactly six roles from /me", async () => {
    const sessions: Record<string, AuthSession> = {
      org_admin: admin,
      team_admin: teamAdmin,
      builder,
      operator,
      viewer,
      auditor,
    };
    for (const [role, session] of Object.entries(sessions)) {
      const response = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: session.cookie } });
      expect(response.statusCode).toBe(200);
      const body = response.json() as { active_role: string; roles_allowed: string[]; permissions: string[] };
      expect(body.active_role).toBe(role);
      expect(body.roles_allowed).toEqual([...TENANT_ROLES]);
      expect([...body.permissions].sort()).toEqual([...ROLE_PERMISSIONS[role as keyof typeof ROLE_PERMISSIONS]].sort());
    }
  });

  test("invite defaults to viewer, accepts all six roles, and rejects legacy member", async () => {
    const defaultInvite = await invite(admin);
    const memberResponse = await app.inject({
      method: "GET",
      url: "/api/v1/organizations/current/members",
      headers: { cookie: admin.cookie },
    });
    const members = (memberResponse.json() as { items: Array<{ id: string; role: string }> }).items;
    expect(members.find((member) => member.id === defaultInvite.memberId)?.role).toBe("viewer");

    const legacy = await app.inject({
      method: "POST",
      url: "/api/v1/organizations/current/members",
      headers: headers(admin),
      payload: { email: email("legacy-member"), role: "member" },
    });
    expect(legacy.statusCode).toBe(400);

    const update = await app.inject({
      method: "PATCH",
      url: `/api/v1/organizations/current/members/${defaultInvite.memberId}`,
      headers: headers(admin),
      payload: { role: "operator" },
    });
    expect(update.statusCode).toBe(200);
    const invalidUpdate = await app.inject({
      method: "PATCH",
      url: `/api/v1/organizations/current/members/${defaultInvite.memberId}`,
      headers: headers(admin),
      payload: { role: "member" },
    });
    expect(invalidUpdate.statusCode).toBe(400);
  });
});

describe("P0-M2.5 Team ACL", () => {
  test("list is scoped by org role and team_members", async () => {
    expect(await listWorkspaceIds(admin)).toEqual(expect.arrayContaining([teamAWorkspace, viewerWorkspace, teamBWorkspace]));
    expect(await listWorkspaceIds(teamAdmin)).toEqual(expect.arrayContaining([teamAWorkspace, viewerWorkspace]));
    expect(await listWorkspaceIds(teamAdmin)).not.toContain(teamBWorkspace);
    expect(await listWorkspaceIds(operator)).not.toContain(teamBWorkspace);
    expect(await listWorkspaceIds(builder)).toContain(teamAWorkspace);
    expect(await listWorkspaceIds(builder)).not.toContain(viewerWorkspace);
    expect(await listWorkspaceIds(viewer)).toEqual([viewerWorkspace]);
  });

  test("auditor receives metadata only from list and detail", async () => {
    const list = await app.inject({ method: "GET", url: "/api/v1/workspaces", headers: { cookie: auditor.cookie } });
    expect(list.statusCode).toBe(200);
    const listItem = (list.json() as { items: Array<Record<string, unknown>> }).items.find((item) => item.id === teamBWorkspace);
    expect(listItem).toBeDefined();
    for (const field of ["host", "url", "image", "image_digest", "resources", "storage", "model_default", "env_base"]) {
      expect(Object.hasOwn(listItem!, field)).toBe(false);
    }

    const detail = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${teamBWorkspace}`,
      headers: { cookie: auditor.cookie },
    });
    expect(detail.statusCode).toBe(200);
    const detailBody = detail.json() as Record<string, unknown>;
    expect(detailBody.team_id).toBe(otherTeam);
    for (const field of ["host", "url", "image", "image_digest", "resources", "storage", "model_default", "env_base"]) {
      expect(Object.hasOwn(detailBody, field)).toBe(false);
    }

    const events = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${teamBWorkspace}/events`,
      headers: { cookie: auditor.cookie },
    });
    expect(events.statusCode).toBe(403);
  });

  test("same-tenant cross-team detail/events/start/stop are 403 and audited; cross-tenant is 404", async () => {
    const countDenials = async () => {
      const row = await harness.ctx.dbPort.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'authz.denied' AND resource_id = ?",
        [teamBWorkspace],
      );
      return Number(row?.count ?? 0);
    };
    const before = await countDenials();
    const requests = [
      app.inject({ method: "GET", url: `/api/v1/workspaces/${teamBWorkspace}`, headers: { cookie: teamAdmin.cookie } }),
      app.inject({ method: "GET", url: `/api/v1/workspaces/${teamBWorkspace}/events`, headers: { cookie: teamAdmin.cookie } }),
      app.inject({ method: "POST", url: `/api/v1/workspaces/${teamBWorkspace}/start`, headers: headers(teamAdmin) }),
      app.inject({ method: "POST", url: `/api/v1/workspaces/${teamBWorkspace}/stop`, headers: headers(teamAdmin) }),
    ];
    for (const response of await Promise.all(requests)) expect(response.statusCode).toBe(403);
    expect(await countDenials()).toBeGreaterThanOrEqual(before + 4);

    const beforeCrossTenant = await countDenials();
    const crossTenantRequests = [
      app.inject({ method: "GET", url: `/api/v1/workspaces/${teamBWorkspace}`, headers: { cookie: otherTenant.cookie } }),
      app.inject({ method: "GET", url: `/api/v1/workspaces/${teamBWorkspace}/events`, headers: { cookie: otherTenant.cookie } }),
      app.inject({ method: "POST", url: `/api/v1/workspaces/${teamBWorkspace}/start`, headers: headers(otherTenant) }),
      app.inject({ method: "POST", url: `/api/v1/workspaces/${teamBWorkspace}/stop`, headers: headers(otherTenant) }),
    ];
    for (const response of await Promise.all(crossTenantRequests)) expect(response.statusCode).toBe(404);
    expect(await countDenials()).toBe(beforeCrossTenant);
  });
});

describe("P0-M2.5 workspace team attribution", () => {
  test("create writes explicit/default team_id, rejects nonmember team, and has no unattributed creations", async () => {
    const explicitCreator = (await invite(admin, "builder")).session;
    await grantWorkspaceEntitlement(harness.ctx, explicitCreator);
    const explicit = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: headers(explicitCreator),
      payload: { display_name: "Explicit team workspace", team_id: defaultTeam },
    });
    expect(explicit.statusCode).toBe(202);
    expect((explicit.json() as { team_id: string }).team_id).toBe(defaultTeam);
    const explicitId = (explicit.json() as { id: string }).id;

    const defaultCreator = (await invite(admin, "builder")).session;
    await grantWorkspaceEntitlement(harness.ctx, defaultCreator);
    const defaulted = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: headers(defaultCreator),
      payload: { display_name: "Default team workspace" },
    });
    expect(defaulted.statusCode).toBe(202);
    expect((defaulted.json() as { team_id: string }).team_id).toBe(defaultTeam);

    const nonmemberCreator = (await invite(admin, "builder")).session;
    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: headers(nonmemberCreator),
      payload: { display_name: "Wrong team workspace", team_id: otherTeam },
    });
    expect(denied.statusCode).toBe(403);

    const detail = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${explicitId}`,
      headers: { cookie: explicitCreator.cookie },
    });
    expect(detail.statusCode).toBe(200);
    expect((detail.json() as { team_id: string }).team_id).toBe(defaultTeam);

    const unowned = await harness.ctx.dbPort.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM workspaces WHERE org_id = ? AND (team_id IS NULL OR team_id = '')",
      [admin.orgId],
    );
    expect(Number(unowned?.count ?? 0)).toBe(0);
  });
});

describe("P0-M2.5 runtime usage ingest", () => {
  test("token route attributes explicit/workspace/default usage, is idempotent and rejects mismatch", async () => {
    const unauthorized = await app.inject({
      method: "POST",
      url: "/api/v1/usage/ingest",
      payload: { org_id: admin.orgId, request_id: uuid() },
    });
    expect(unauthorized.statusCode).toBe(401);

    const ingest = (requestId: string, extra: Record<string, unknown> = {}) =>
      app.inject({
        method: "POST",
        url: "/api/v1/usage/ingest",
        headers: { authorization: "Bearer p025-ingest-secret" },
        payload: { org_id: admin.orgId, request_id: requestId, ...extra },
      });

    const explicitRequest = uuid();
    const explicit = await ingest(explicitRequest, { team_id: defaultTeam, model_id: "model-a", tokens_input: 10 });
    expect(explicit.statusCode).toBe(201);
    expect(explicit.json()).toMatchObject({ team_id: defaultTeam, unattributed: false, duplicate: false });
    const duplicate = await ingest(explicitRequest, { team_id: defaultTeam });
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json()).toMatchObject({ id: (explicit.json() as { id: string }).id, duplicate: true });

    const inherited = await ingest(uuid(), { workspace_id: teamBWorkspace });
    expect(inherited.statusCode).toBe(201);
    expect(inherited.json()).toMatchObject({ team_id: otherTeam, unattributed: false });

    const fallback = await ingest(uuid());
    expect(fallback.statusCode).toBe(201);
    expect(fallback.json()).toMatchObject({ team_id: defaultTeam, unattributed: true });

    const mismatch = await ingest(uuid(), { team_id: defaultTeam, workspace_id: teamBWorkspace });
    expect(mismatch.statusCode).toBe(400);
    expect((mismatch.json() as { error: { details?: { reason?: string } } }).error.details?.reason).toBe("attribution_mismatch");
  });
});

describe("P0-M2.5 SCIM token lifecycle", () => {
  test("plaintext appears only on create/rotate and create/revoke are audited", async () => {
    const forbidden = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${admin.orgId}/scim-tokens`,
      headers: { cookie: teamAdmin.cookie },
    });
    expect(forbidden.statusCode).toBe(403);

    const created = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${admin.orgId}/scim-tokens`,
      headers: headers(admin),
      payload: { label: "acceptance" },
    });
    expect(created.statusCode).toBe(201);
    const createdBody = created.json() as { id: string; plaintext: string; prefix: string; warning: string };
    expect(createdBody.plaintext).toStartWith(createdBody.prefix);
    expect(createdBody.warning).toBeString();

    const listed = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${admin.orgId}/scim-tokens`,
      headers: { cookie: admin.cookie },
    });
    expect(listed.statusCode).toBe(200);
    const listedBody = listed.json() as { items: Array<Record<string, unknown>> };
    const listedToken = listedBody.items.find((item) => item.id === createdBody.id)!;
    expect(listedToken.prefix).toBe(createdBody.prefix);
    expect(Object.hasOwn(listedToken, "plaintext")).toBe(false);
    expect(Object.hasOwn(listedToken, "token_hash")).toBe(false);
    expect(listed.body).not.toContain(createdBody.plaintext);

    const rotated = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${admin.orgId}/scim-tokens/${createdBody.id}/rotate`,
      headers: headers(admin),
      payload: {},
    });
    expect(rotated.statusCode).toBe(201);
    const rotatedBody = rotated.json() as { id: string; plaintext: string };
    expect(rotatedBody.plaintext).not.toBe(createdBody.plaintext);

    const revoked = await app.inject({
      method: "DELETE",
      url: `/api/v1/orgs/${admin.orgId}/scim-tokens/${rotatedBody.id}`,
      headers: headers(admin),
    });
    expect(revoked.statusCode).toBe(204);

    const afterRevoke = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${admin.orgId}/scim-tokens`,
      headers: { cookie: admin.cookie },
    });
    const revokedItem = (afterRevoke.json() as { items: Array<Record<string, unknown>> }).items.find(
      (item) => item.id === rotatedBody.id,
    )!;
    expect(revokedItem.revoked_at).toBeString();

    for (const action of ["scim.token.create", "scim.token.rotate", "scim.token.revoke"]) {
      const audit = await harness.ctx.dbPort.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM audit_logs WHERE action = ?",
        [action],
      );
      expect(Number(audit?.count ?? 0)).toBeGreaterThan(0);
    }
  });
});