// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { devLogin, headers, setupHarness, type AuthSession, type TestHarness } from "./helpers/app";
import { evaluateCapabilityAccess } from "../src/services/capabilities";
import { getCapability, listCapabilityVersions } from "../src/repositories/capabilities";

/**
 * P0-M3 capability catalogue acceptance suite:
 *   - draft -> publish -> rollback -> deprecate -> offline state machine, monotonic versions,
 *     duplicate-publish idempotency and illegal transitions;
 *   - grant matrix (team/user, view/use/run/publish), cross-team/cross-tenant 404s, immediate
 *     revocation;
 *   - internal P1 pull feed (service token, since cursor, org filter, version content).
 */
let harness: TestHarness;
let app: FastifyInstance;

const email = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;
const hash = (seed: string) => `${seed}`.padEnd(16, "0");

async function invite(admin: AuthSession, role: string): Promise<AuthSession> {
  const address = email(`m3-${role}`);
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/organizations/current/members",
    headers: headers(admin),
    payload: { email: address, role },
  });
  expect(response.statusCode).toBe(201);
  return devLogin(app, address);
}

async function createCapability(session: AuthSession, body: Record<string, unknown> = {}) {
  return app.inject({
    method: "POST",
    url: "/api/v1/capabilities",
    headers: headers(session),
    payload: {
      key: `skill.${crypto.randomUUID().slice(0, 8)}`,
      name: "Test capability",
      category: "skill",
      visibility: "org",
      ...body,
    },
  });
}

async function addVersion(session: AuthSession, capabilityId: string, content: Record<string, unknown>, seed: string) {
  return app.inject({
    method: "POST",
    url: `/api/v1/capabilities/${capabilityId}/versions`,
    headers: headers(session),
    payload: { content, content_hash: hash(seed) },
  });
}

function publish(session: AuthSession, capabilityId: string, version: number) {
  return app.inject({
    method: "POST",
    url: `/api/v1/capabilities/${capabilityId}/versions/${version}/publish`,
    headers: headers(session),
  });
}

function rollback(session: AuthSession, capabilityId: string, version: number) {
  return app.inject({
    method: "POST",
    url: `/api/v1/capabilities/${capabilityId}/versions/${version}/rollback`,
    headers: headers(session),
  });
}

beforeAll(async () => {
  harness = await setupHarness({ INTERNAL_SERVICE_TOKEN: "test-internal-service-token", MOCK_PROVISION_MS: "5" });
  app = harness.app;
});

afterAll(async () => {
  await harness.close();
});

describe("M3 capability state machine", () => {
  test("M3-CAP-01 builder creates a draft capability; operator publishes and rollback writes a new version", async () => {
    const admin = await devLogin(app, email("cap-admin"));
    const builder = await invite(admin, "builder");
    const operator = await invite(admin, "operator");

    const created = await createCapability(builder, { content: { system: "v1" }, content_hash: hash("v1") });
    expect(created.statusCode).toBe(201);
    const capability = created.json() as {
      id: string;
      status: string;
      versions: Array<{ version: number; status: string; content_hash: string }>;
    };
    expect(capability.status).toBe("active");
    expect(capability.versions).toHaveLength(1);
    expect(capability.versions[0]!.version).toBe(1);
    expect(capability.versions[0]!.status).toBe("draft");

    // builder cannot publish (operator/org_admin only)
    expect((await publish(builder, capability.id, 1)).statusCode).toBe(403);

    const first = await publish(operator, capability.id, 1);
    expect(first.statusCode).toBe(200);
    expect((first.json() as { status: string; idempotent: boolean }).status).toBe("published");
    expect((first.json() as { idempotent: boolean }).idempotent).toBe(false);

    // duplicate publish is idempotent
    const duplicate = await publish(operator, capability.id, 1);
    expect(duplicate.statusCode).toBe(200);
    expect((duplicate.json() as { idempotent: boolean }).idempotent).toBe(true);

    // version 2 supersedes version 1
    const v2 = await addVersion(builder, capability.id, { system: "v2" }, "v2");
    expect(v2.statusCode).toBe(201);
    expect((v2.json() as { version: number }).version).toBe(2);
    expect((await publish(operator, capability.id, 2)).statusCode).toBe(200);

    // rollback to version 1 creates version 3 with version 1's content hash
    const rolled = await rollback(operator, capability.id, 1);
    expect(rolled.statusCode).toBe(200);
    const rolledBody = rolled.json() as { version: number; content_hash: string };
    expect(rolledBody.version).toBe(3);
    expect(rolledBody.content_hash).toBe(hash("v1"));

    const versions = await listCapabilityVersions(harness.ctx.dbPort, admin.orgId, capability.id);
    expect(versions.map((row) => [row.version, row.status])).toEqual([
      [1, "rolled_back"],
      [2, "rolled_back"],
      [3, "published"],
    ]);
    const catalogue = await getCapability(harness.ctx, admin.orgId, capability.id);
    expect(catalogue?.current_version).toBe(3);
    expect(catalogue?.version).toBe("3");

    // audit trail and outbox events
    const audits = harness.ctx.sqlite
      .query<{ action: string }, [string]>("SELECT action FROM audit_logs WHERE org_id = ?")
      .all(admin.orgId)
      .map((row) => row.action);
    expect(audits).toContain("capability.create");
    expect(audits).toContain("capability.version.publish");
    expect(audits).toContain("capability.version.rollback");
    const events = harness.ctx.sqlite
      .query<{ topic: string; payload: string }, [string]>("SELECT topic, payload FROM outbox_events WHERE org_id = ?")
      .all(admin.orgId);
    const published = events.filter((row) => row.topic === "capability.published");
    expect(published.length).toBeGreaterThanOrEqual(3);
    expect(published.every((row) => JSON.parse(row.payload).capability_id === capability.id)).toBe(true);
  });

  test("M3-CAP-02 illegal transitions are rejected", async () => {
    const admin = await devLogin(app, email("cap-illegal"));
    const operator = await invite(admin, "operator");
    const created = await createCapability(admin, { visibility: "org" });
    const capabilityId = (created.json() as { id: string }).id;
    const draft = await addVersion(admin, capabilityId, { v: 2 }, "draft2");
    expect(draft.statusCode).toBe(201);

    // rollback to a draft version is illegal
    expect((await rollback(operator, capabilityId, 2)).statusCode).toBe(409);

    // publish then attempt to publish the superseded version again
    expect((await publish(operator, capabilityId, 1)).statusCode).toBe(200);
    expect((await publish(operator, capabilityId, 2)).statusCode).toBe(200);
    expect((await publish(operator, capabilityId, 1)).statusCode).toBe(409);

    // deprecate blocks new versions; offline is terminal
    expect((await app.inject({ method: "POST", url: `/api/v1/capabilities/${capabilityId}/deprecate`, headers: headers(admin) })).statusCode).toBe(200);
    expect((await addVersion(admin, capabilityId, { v: 3 }, "draft3")).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: `/api/v1/capabilities/${capabilityId}/offline`, headers: headers(admin) })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/v1/capabilities/${capabilityId}/deprecate`, headers: headers(admin) })).statusCode).toBe(409);
    const catalogue = await getCapability(harness.ctx, admin.orgId, capabilityId);
    expect(catalogue?.status).toBe("offline");
    expect(Boolean(catalogue?.enabled)).toBe(false);
  });
});

describe("M3 capability grants", () => {
  test("M3-GRANT-01 team/user grants drive view/use/run and revoke takes effect immediately", async () => {
    const admin = await devLogin(app, email("grant-admin"));
    const builder = await invite(admin, "builder");
    const created = await createCapability(admin, { visibility: "private" });
    const capabilityId = (created.json() as { id: string }).id;
    await addVersion(admin, capabilityId, { body: "private" }, "grant");
    expect((await publish(admin, capabilityId, 1)).statusCode).toBe(200);

    // private capability is invisible to the builder before any grant
    const hidden = await app.inject({ method: "GET", url: `/api/v1/capabilities/${capabilityId}`, headers: { cookie: builder.cookie } });
    expect(hidden.statusCode).toBe(404);

    const builderTeams = await app.inject({ method: "GET", url: "/api/v1/teams", headers: { cookie: builder.cookie } });
    expect(builderTeams.statusCode).toBe(200);
    const member = (builderTeams.json() as { items: Array<{ id: string }> }).items[0]!;
    expect(member.id).toBeString();

    // explicit user grant unlocks view + use but not run
    const userGrant = await app.inject({
      method: "POST",
      url: "/api/v1/capability-grants",
      headers: headers(admin),
      payload: { capability_id: capabilityId, subject_type: "user", subject_id: builder.userId, actions: ["view", "use"], reason: "pilot" },
    });
    expect(userGrant.statusCode).toBe(201);
    const grantId = (userGrant.json() as { id: string }).id;
    const principal = { kind: "session" as const, userId: builder.userId, orgId: builder.orgId, role: "builder" as const, scopes: ["*"] };
    let capability = (await getCapability(harness.ctx, admin.orgId, capabilityId))!;
    expect((await evaluateCapabilityAccess(harness.ctx, principal, capability, "view")).allowed).toBe(true);
    expect((await evaluateCapabilityAccess(harness.ctx, principal, capability, "use")).allowed).toBe(true);
    expect((await evaluateCapabilityAccess(harness.ctx, principal, capability, "run")).allowed).toBe(false);

    // team grant adds run for members of that team
    const teamGrant = await app.inject({
      method: "POST",
      url: "/api/v1/capability-grants",
      headers: headers(admin),
      payload: { capability_id: capabilityId, subject_type: "team", subject_id: member.id, actions: ["run"] },
    });
    expect(teamGrant.statusCode).toBe(201);
    expect((await evaluateCapabilityAccess(harness.ctx, principal, capability, "run")).allowed).toBe(true);

    // revoking the user grant removes view/use immediately; the team grant keeps run
    const revoked = await app.inject({ method: "DELETE", url: `/api/v1/capability-grants/${grantId}`, headers: headers(admin) });
    expect(revoked.statusCode).toBe(204);
    capability = (await getCapability(harness.ctx, admin.orgId, capabilityId))!;
    expect((await evaluateCapabilityAccess(harness.ctx, principal, capability, "view")).allowed).toBe(false);
    expect((await evaluateCapabilityAccess(harness.ctx, principal, capability, "use")).allowed).toBe(false);
    expect((await evaluateCapabilityAccess(harness.ctx, principal, capability, "run")).allowed).toBe(true);

    // duplicate active grant for the same subject is a conflict
    const duplicate = await app.inject({
      method: "POST",
      url: "/api/v1/capability-grants",
      headers: headers(admin),
      payload: { capability_id: capabilityId, subject_type: "team", subject_id: member.id, actions: ["use"] },
    });
    expect(duplicate.statusCode).toBe(409);

    // grant creation/revocation writes audit
    const actions = harness.ctx.sqlite
      .query<{ action: string }, [string]>("SELECT action FROM audit_logs WHERE org_id = ?")
      .all(admin.orgId)
      .map((row) => row.action);
    expect(actions).toContain("capability.grant.create");
    expect(actions).toContain("capability.grant.revoke");
  });

  test("M3-GRANT-02 cross-team / cross-tenant grants are concealed and scoped", async () => {
    const admin = await devLogin(app, email("grant-x-admin"));
    const outsider = await devLogin(app, email("grant-x-other"));
    const teamAdmin = await invite(admin, "team_admin");
    const builder = await invite(admin, "builder");
    const created = await createCapability(admin, { visibility: "org" });
    const capabilityId = (created.json() as { id: string }).id;

    const teamA = (await app.inject({ method: "POST", url: "/api/v1/teams", headers: headers(admin), payload: { name: "Team A" } })).json() as { id: string };
    const teamB = (await app.inject({ method: "POST", url: "/api/v1/teams", headers: headers(admin), payload: { name: "Team B" } })).json() as { id: string };
    const defaultTeam = harness.ctx.sqlite
      .query<{ id: string }, [string]>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE")
      .get(admin.orgId)!.id;
    // invitations enroll into the default team; drop it so team_admin is scoped to teamA only
    await app.inject({
      method: "DELETE",
      url: `/api/v1/teams/${defaultTeam}/members/${teamAdmin.userId}`,
      headers: headers(admin),
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/teams/${teamA.id}/members`,
      headers: headers(admin),
      payload: { user_id: teamAdmin.userId, role: "team_admin" },
    });
    const memberA = await invite(admin, "builder");
    await app.inject({
      method: "POST",
      url: `/api/v1/teams/${teamA.id}/members`,
      headers: headers(admin),
      payload: { user_id: memberA.userId, role: "member" },
    });

    // cross-tenant capability read and grant are concealed as 404
    const crossTenant = await app.inject({
      method: "GET",
      url: `/api/v1/capabilities/${capabilityId}`,
      headers: { cookie: outsider.cookie },
    });
    expect(crossTenant.statusCode).toBe(404);
    const crossTenantGrant = await app.inject({
      method: "POST",
      url: "/api/v1/capability-grants",
      headers: headers(outsider),
      payload: { capability_id: capabilityId, subject_type: "user", subject_id: outsider.userId, actions: ["view"] },
    });
    expect(crossTenantGrant.statusCode).toBe(404);

    // builder without admin scope gets a concealed 404, not a 403
    const asBuilder = await app.inject({
      method: "POST",
      url: "/api/v1/capability-grants",
      headers: headers(builder),
      payload: { capability_id: capabilityId, subject_type: "team", subject_id: teamA.id, actions: ["use"] },
    });
    expect(asBuilder.statusCode).toBe(404);

    // team_admin can grant a team scope they administer
    const ownTeam = await app.inject({
      method: "POST",
      url: "/api/v1/capability-grants",
      headers: headers(teamAdmin),
      payload: { capability_id: capabilityId, subject_type: "team", subject_id: teamA.id, actions: ["use"] },
    });
    expect(ownTeam.statusCode).toBe(201);

    // ...and a user that belongs to that team
    const ownUser = await app.inject({
      method: "POST",
      url: "/api/v1/capability-grants",
      headers: headers(teamAdmin),
      payload: { capability_id: capabilityId, subject_type: "user", subject_id: memberA.userId, actions: ["view", "use"] },
    });
    expect(ownUser.statusCode).toBe(201);

    // ...but not another team's team or user
    const crossTeam = await app.inject({
      method: "POST",
      url: "/api/v1/capability-grants",
      headers: headers(teamAdmin),
      payload: { capability_id: capabilityId, subject_type: "team", subject_id: teamB.id, actions: ["use"] },
    });
    expect(crossTeam.statusCode).toBe(404);
    const crossTeamUser = await app.inject({
      method: "POST",
      url: "/api/v1/capability-grants",
      headers: headers(teamAdmin),
      payload: { capability_id: capabilityId, subject_type: "user", subject_id: builder.userId, actions: ["use"] },
    });
    expect(crossTeamUser.statusCode).toBe(404);

    // A team_admin cannot use a subject in their team to grant on another team's capability.
    const foreignCapabilityResponse = await createCapability(admin, { visibility: "team", team_id: teamB.id });
    expect(foreignCapabilityResponse.statusCode).toBe(201);
    const foreignCapabilityId = (foreignCapabilityResponse.json() as { id: string }).id;
    const foreignCapabilityGrant = await app.inject({
      method: "POST",
      url: "/api/v1/capability-grants",
      headers: headers(teamAdmin),
      payload: { capability_id: foreignCapabilityId, subject_type: "team", subject_id: teamA.id, actions: ["use"] },
    });
    expect(foreignCapabilityGrant.statusCode).toBe(404);

    // The same capability-ownership check applies to revocation, even when the subject is in scope.
    const adminForeignGrant = await app.inject({
      method: "POST",
      url: "/api/v1/capability-grants",
      headers: headers(admin),
      payload: { capability_id: foreignCapabilityId, subject_type: "team", subject_id: teamA.id, actions: ["use"] },
    });
    expect(adminForeignGrant.statusCode).toBe(201);
    const foreignCapabilityGrantId = (adminForeignGrant.json() as { id: string }).id;
    const foreignCapabilityRevoke = await app.inject({
      method: "DELETE",
      url: `/api/v1/capability-grants/${foreignCapabilityGrantId}`,
      headers: headers(teamAdmin),
    });
    expect(foreignCapabilityRevoke.statusCode).toBe(404);

    // publish/manage grants escalate beyond a team_admin: visible 403
    const escalation = await app.inject({
      method: "POST",
      url: "/api/v1/capability-grants",
      headers: headers(teamAdmin),
      payload: { capability_id: capabilityId, subject_type: "team", subject_id: teamA.id, actions: ["publish"] },
    });
    expect(escalation.statusCode).toBe(403);

    // revoking a grant outside the team_admin scope is concealed as 404
    const foreignGrant = await app.inject({
      method: "POST",
      url: "/api/v1/capability-grants",
      headers: headers(admin),
      payload: { capability_id: capabilityId, subject_type: "team", subject_id: teamB.id, actions: ["use"] },
    });
    expect(foreignGrant.statusCode).toBe(201);
    const foreignGrantId = (foreignGrant.json() as { id: string }).id;
    const forbiddenRevoke = await app.inject({
      method: "DELETE",
      url: `/api/v1/capability-grants/${foreignGrantId}`,
      headers: headers(teamAdmin),
    });
    expect(forbiddenRevoke.statusCode).toBe(404);

    // denial audits keep cross-team grant and revoke-scope reasons distinct
    const denied = harness.ctx.sqlite
      .query<{ detail: string }, [string]>("SELECT detail FROM audit_logs WHERE org_id = ? AND action = 'capability.grant.denied'")
      .all(admin.orgId)
      .map((row) => JSON.parse(row.detail) as { reason?: string });
    expect(denied.some((entry) => entry.reason === "cross_team_requires_org_admin")).toBe(true);
    expect(denied.some((entry) => entry.reason === "capability_outside_admin_scope")).toBe(true);
    expect(denied.some((entry) => entry.reason === "grant_outside_admin_scope")).toBe(true);
  });

  test("M3-CAP-03 capability PATCH team scope is concealed for admins of other teams", async () => {
    const admin = await devLogin(app, email("patch-scope-admin"));
    const teamAAdmin = await invite(admin, "team_admin");
    const teamBAdmin = await invite(admin, "team_admin");
    const teamA = (await app.inject({ method: "POST", url: "/api/v1/teams", headers: headers(admin), payload: { name: "Patch Team A" } })).json() as { id: string };
    const teamB = (await app.inject({ method: "POST", url: "/api/v1/teams", headers: headers(admin), payload: { name: "Patch Team B" } })).json() as { id: string };
    const created = await createCapability(admin, { visibility: "team", team_id: teamA.id });
    expect(created.statusCode).toBe(201);
    const capabilityId = (created.json() as { id: string }).id;
    await app.inject({
      method: "POST",
      url: `/api/v1/teams/${teamA.id}/members`,
      headers: headers(admin),
      payload: { user_id: teamAAdmin.userId, role: "team_admin" },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/teams/${teamB.id}/members`,
      headers: headers(admin),
      payload: { user_id: teamBAdmin.userId, role: "team_admin" },
    });

    // team_admin of the owning team may edit metadata but cannot move the capability elsewhere
    const move = await app.inject({
      method: "PATCH",
      url: `/api/v1/capabilities/${capabilityId}`,
      headers: headers(teamAAdmin),
      payload: { team_id: teamB.id },
    });
    expect(move.statusCode).toBe(404);

    // team_admin of another team cannot patch the capability at all
    const foreign = await app.inject({
      method: "PATCH",
      url: `/api/v1/capabilities/${capabilityId}`,
      headers: headers(teamBAdmin),
      payload: { name: "hijacked" },
    });
    expect(foreign.statusCode).toBe(404);

    const denied = harness.ctx.sqlite
      .query<{ detail: string }, [string]>("SELECT detail FROM audit_logs WHERE org_id = ? AND action = 'authz.denied'")
      .all(admin.orgId)
      .map((row) => JSON.parse(row.detail) as { capability_action?: string });
    expect(denied.some((entry) => entry.capability_action === "team_transfer")).toBe(true);
    expect(denied.some((entry) => entry.capability_action === "edit")).toBe(true);
  });
});

describe("M3 internal P1 pull surface", () => {
  test("M3-INTERNAL-01 changes feed is org-filtered, cursor-based and version content is fetchable", async () => {
    const admin = await devLogin(app, email("internal-admin"));
    const other = await devLogin(app, email("internal-other"));
    const created = await createCapability(admin, { visibility: "org", content: { hello: "world" }, content_hash: hash("internal") });
    const capabilityId = (created.json() as { id: string }).id;
    expect((await publish(admin, capabilityId, 1)).statusCode).toBe(200);

    const unauthorized = await app.inject({ method: "GET", url: `/internal/capabilities/changes?org=${admin.orgId}` });
    expect(unauthorized.statusCode).toBe(401);
    const wrongToken = await app.inject({
      method: "GET",
      url: `/internal/capabilities/changes?org=${admin.orgId}`,
      headers: { authorization: "Bearer wrong-token-1234" },
    });
    expect(wrongToken.statusCode).toBe(401);

    const feed = await app.inject({
      method: "GET",
      url: `/internal/capabilities/changes?org=${admin.orgId}&since=0`,
      headers: { authorization: "Bearer test-internal-service-token" },
    });
    expect(feed.statusCode).toBe(200);
    const body = feed.json() as {
      next_seq: number;
      items: Array<{ topic: string; capability_id: string; version: number; content_hash: string; event_seq: number }>;
    };
    const event = body.items.find((item) => item.capability_id === capabilityId && item.topic === "capability.published");
    expect(event).toBeDefined();
    expect(event!.version).toBe(1);
    expect(event!.content_hash).toBe(hash("internal"));
    expect(body.next_seq).toBeGreaterThan(0);

    // idempotent: replaying the same cursor yields the same events
    const replay = await app.inject({
      method: "GET",
      url: `/internal/capabilities/changes?org=${admin.orgId}&since=0`,
      headers: { authorization: "Bearer test-internal-service-token" },
    });
    expect((replay.json() as { items: unknown[] }).items).toEqual(body.items);
    // cursor past the end yields nothing
    const empty = await app.inject({
      method: "GET",
      url: `/internal/capabilities/changes?org=${admin.orgId}&since=${body.next_seq}`,
      headers: { authorization: "Bearer test-internal-service-token" },
    });
    expect((empty.json() as { items: unknown[] }).items).toHaveLength(0);

    // org filter: other tenant sees none of A's events
    const otherFeed = await app.inject({
      method: "GET",
      url: `/internal/capabilities/changes?org=${other.orgId}&since=0`,
      headers: { authorization: "Bearer test-internal-service-token" },
    });
    expect((otherFeed.json() as { items: unknown[] }).items).toHaveLength(0);

    const content = await app.inject({
      method: "GET",
      url: `/internal/capabilities/${capabilityId}/versions/1?org=${admin.orgId}`,
      headers: { authorization: "Bearer test-internal-service-token" },
    });
    expect(content.statusCode).toBe(200);
    const contentBody = content.json() as { content: Record<string, unknown>; content_hash: string; status: string };
    expect(contentBody.content).toEqual({ hello: "world" });
    expect(contentBody.status).toBe("published");

    // cross-tenant version read is 404
    const crossTenant = await app.inject({
      method: "GET",
      url: `/internal/capabilities/${capabilityId}/versions/1?org=${other.orgId}`,
      headers: { authorization: "Bearer test-internal-service-token" },
    });
    expect(crossTenant.statusCode).toBe(404);
  });
});
