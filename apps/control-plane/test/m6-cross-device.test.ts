// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { findApprovedInvocationApproval } from "../src/repositories/mcp-gateway";
import { devLogin, headers, setupHarness, type AuthSession, type TestHarness } from "./helpers/app";

let harness: TestHarness;
let app: FastifyInstance;

beforeAll(async () => {
  harness = await setupHarness();
  app = harness.app;
});

afterAll(async () => {
  await harness.close();
});

const email = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;

type Role = "org_admin" | "team_admin" | "builder" | "operator" | "viewer" | "auditor";

interface ErrorBody {
  error: { code: string; reason?: string; details?: Record<string, unknown> };
}

async function inviteRole(admin: AuthSession, role: Role): Promise<AuthSession> {
  const address = email(`m6-${role}`);
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/organizations/current/members",
    headers: headers(admin),
    payload: { email: address, role },
  });
  expect(response.statusCode).toBe(201);
  return devLogin(app, address);
}
async function addTeamMember(
  admin: AuthSession,
  teamId: string,
  session: AuthSession,
  role: "team_admin" | "member",
): Promise<void> {
  const response = await app.inject({
    method: "POST",
    url: `/api/v1/teams/${teamId}/members`,
    headers: headers(admin),
    payload: { email: session.email, role },
  });
  expect(response.statusCode).toBe(201);
}

async function createTeam(admin: AuthSession, name: string): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/teams",
    headers: headers(admin),
    payload: { name },
  });
  expect(response.statusCode).toBe(201);
  return (response.json() as { id: string }).id;
}

function defaultTeamId(orgId: string): string {
  const row = harness.ctx.sqlite
    .query<{ id: string }, [string]>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE LIMIT 1")
    .get(orgId);
  if (!row) throw new Error("default team not found");
  return row.id;
}

function seedNotification(orgId: string, userId: string, input: { title?: string; kind?: string } = {}): string {
  const id = crypto.randomUUID();
  harness.ctx.sqlite
    .query(
      `INSERT INTO notifications (id, org_id, user_id, kind, title, body, ref, read_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'body', '{"approval_id":"a1"}', NULL, ?)`,
    )
    .run(id, orgId, userId, input.kind ?? "approval", input.title ?? "Pending approval", Date.now());
  return id;
}

function seedAppEntitlement(
  orgId: string,
  userId: string,
  teamId: string,
): { entitlementId: string; appId: string } {
  const appId = crypto.randomUUID();
  const entitlementId = crypto.randomUUID();
  const now = Date.now();
  const appSlug = `m6-app-${appId.slice(0, 8)}`;
  harness.ctx.sqlite
    .query(
      `INSERT INTO applications
         (id, org_id, team_id, name, slug, status, visibility, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 'M6 App', ?, 'live', 'team', ?, ?, ?)`,
    )
    .run(appId, orgId, teamId, appSlug, userId, now, now);
  harness.ctx.sqlite
    .query(
      `INSERT INTO app_entitlements
         (id, org_id, user_id, team_id, app_id, state, support_reason, requested_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', 'm6 test', ?, ?, ?)`,
    )
    .run(entitlementId, orgId, userId, teamId, appId, now, now, now);
  return { entitlementId, appId };
}

function seedMcpApproval(orgId: string, teamId: string, requestedBy: string): string {
  const id = crypto.randomUUID();
  const now = Date.now();
  harness.ctx.sqlite
    .query(
      `INSERT INTO approvals
         (id, org_id, team_id, subject_type, subject_id, action, status, requested_by, metadata, created_at, expires_at)
       VALUES (?, ?, ?, 'mcp_tool', 'tool-doc-write', 'invoke', 'pending', ?, ?, ?, ?)`,
    )
    .run(id, orgId, teamId, requestedBy, JSON.stringify({ tool_name: "doc.write", connection_id: "conn-1" }), now, now + 60_000);
  return id;
}

function auditCount(action: string, resourceId?: string): number {
  const row = resourceId
    ? harness.ctx.sqlite
        .query<{ c: number }, [string, string]>("SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND resource_id = ?")
        .get(action, resourceId)
    : harness.ctx.sqlite
        .query<{ c: number }, [string]>("SELECT COUNT(*) AS c FROM audit_logs WHERE action = ?")
        .get(action);
  return Number(row?.c ?? 0);
}

function sqliteDeviceSessions(deviceId: string): Array<{ session_id: string; revoked_at: number | null }> {
  return harness.ctx.sqlite
    .query<{ session_id: string; revoked_at: number | null }, [string]>(
      "SELECT session_id, revoked_at FROM device_sessions WHERE device_id = ?",
    )
    .all(deviceId);
}

describe("P0-M6 cross-device minimal loop", () => {
  test("M6-DEVICE register binds the session, revoke invalidates it, audit is written", async () => {
    const owner = await devLogin(app, email("m6-device-owner"));
    const registered = await app.inject({
      method: "POST",
      url: "/api/v1/devices",
      headers: headers(owner),
      payload: { platform: "desktop", name: "Studio Mac" },
    });
    expect(registered.statusCode).toBe(201);
    const body = registered.json() as {
      device: { id: string; platform: string; name: string; state: string; user_id: string };
      pairing_code: string;
      pairing_code_expires_at: string;
    };
    expect(body.device.platform).toBe("desktop");
    expect(body.device.state).toBe("active");
    expect(body.device.user_id).toBe(owner.userId);
    expect(body.pairing_code.startsWith("OD-")).toBe(true);
    expect(Number.isNaN(Date.parse(body.pairing_code_expires_at))).toBe(false);

    const bound = sqliteDeviceSessions(body.device.id);
    expect(bound).toHaveLength(1);
    expect(bound[0]!.revoked_at).toBeNull();

    const listed = await app.inject({ method: "GET", url: "/api/v1/devices", headers: { cookie: owner.cookie } });
    expect(listed.statusCode).toBe(200);
    const page = listed.json() as { items: Array<{ id: string; state: string }>; next_offset: number | null };
    expect(page.items.some((item) => item.id === body.device.id)).toBe(true);
    expect(page.next_offset).toBeNull();

    const revoked = await app.inject({
      method: "POST",
      url: `/api/v1/devices/${body.device.id}/revoke`,
      headers: headers(owner),
    });
    expect(revoked.statusCode).toBe(200);
    const revokedBody = revoked.json() as { device: { state: string; revoked_at: string | null }; sessions_revoked: number };
    expect(revokedBody.device.state).toBe("revoked");
    expect(revokedBody.device.revoked_at).toBeString();
    expect(revokedBody.sessions_revoked).toBe(1);
    expect(sqliteDeviceSessions(body.device.id).every((row) => row.revoked_at !== null)).toBe(true);

    // The session bound to the device is now revoked: every later request must fail auth.
    const afterRevoke = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: owner.cookie } });
    expect(afterRevoke.statusCode).toBe(401);

    expect(auditCount("device.registered", body.device.id)).toBe(1);
    expect(auditCount("device.revoked", body.device.id)).toBe(1);
  });

  test("M6-DEVICE cross-tenant ids are 404 and device.manage is required for someone else's device", async () => {
    const admin = await devLogin(app, email("m6-device-admin"));
    const otherTenant = await devLogin(app, email("m6-device-other"));
    const viewer = await inviteRole(admin, "viewer");

    const adminDevice = await app.inject({
      method: "POST",
      url: "/api/v1/devices",
      headers: headers(admin),
      payload: { platform: "web", name: "Admin Browser" },
    });
    expect(adminDevice.statusCode).toBe(201);
    const adminDeviceId = (adminDevice.json() as { device: { id: string } }).device.id;

    const crossTenant = await app.inject({
      method: "POST",
      url: `/api/v1/devices/${adminDeviceId}/revoke`,
      headers: headers(otherTenant),
    });
    expect(crossTenant.statusCode).toBe(404);

    const viewerDenied = await app.inject({
      method: "POST",
      url: `/api/v1/devices/${adminDeviceId}/revoke`,
      headers: headers(viewer),
    });
    expect(viewerDenied.statusCode).toBe(403);
    expect((viewerDenied.json() as ErrorBody).error.details?.permission).toBe("device.manage");

    // A viewer can still register and revoke their own device.
    const viewerDevice = await app.inject({
      method: "POST",
      url: "/api/v1/devices",
      headers: headers(viewer),
      payload: { platform: "mobile", name: "Pixel" },
    });
    expect(viewerDevice.statusCode).toBe(201);
    const viewerDeviceId = (viewerDevice.json() as { device: { id: string } }).device.id;
    // Register a second device before the first revoke invalidates this browser session.
    const viewerSecondDevice = await app.inject({
      method: "POST",
      url: "/api/v1/devices",
      headers: headers(viewer),
      payload: { platform: "web", name: "Viewer Browser" },
    });
    expect(viewerSecondDevice.statusCode).toBe(201);
    const viewerSecondDeviceId = (viewerSecondDevice.json() as { device: { id: string } }).device.id;
    const selfRevoke = await app.inject({
      method: "POST",
      url: `/api/v1/devices/${viewerDeviceId}/revoke`,
      headers: headers(viewer),
    });
    expect(selfRevoke.statusCode).toBe(200);

    // org_admin holds device.manage and may revoke another user's device in the same tenant.
    const manageRevoke = await app.inject({
      method: "POST",
      url: `/api/v1/devices/${viewerSecondDeviceId}/revoke`,
      headers: headers(admin),
    });
    expect(manageRevoke.statusCode).toBe(200);
  });

  test("M6-DEVICE tenant scope belongs to org_admin/auditor; operator has no device permission", async () => {
    const admin = await devLogin(app, email("m6-device-scope-admin"));
    const builder = await inviteRole(admin, "builder");
    const auditor = await inviteRole(admin, "auditor");
    const viewer = await inviteRole(admin, "viewer");
    const operator = await inviteRole(admin, "operator");

    const builderDevice = await app.inject({
      method: "POST",
      url: "/api/v1/devices",
      headers: headers(builder),
      payload: { platform: "desktop", name: "Builder Laptop" },
    });
    expect(builderDevice.statusCode).toBe(201);
    const builderDeviceId = (builderDevice.json() as { device: { id: string } }).device.id;

    const adminList = await app.inject({ method: "GET", url: "/api/v1/devices", headers: { cookie: admin.cookie } });
    expect(adminList.statusCode).toBe(200);
    expect((adminList.json() as { items: Array<{ id: string }> }).items.some((item) => item.id === builderDeviceId)).toBe(true);

    const auditorList = await app.inject({ method: "GET", url: "/api/v1/devices", headers: { cookie: auditor.cookie } });
    expect(auditorList.statusCode).toBe(200);
    expect((auditorList.json() as { items: Array<{ id: string }> }).items.some((item) => item.id === builderDeviceId)).toBe(true);

    const viewerList = await app.inject({ method: "GET", url: "/api/v1/devices", headers: { cookie: viewer.cookie } });
    expect(viewerList.statusCode).toBe(200);
    expect((viewerList.json() as { items: Array<{ id: string }> }).items.some((item) => item.id === builderDeviceId)).toBe(false);

    const operatorRegister = await app.inject({
      method: "POST",
      url: "/api/v1/devices",
      headers: headers(operator),
      payload: { platform: "web", name: "Operator Browser" },
    });
    expect(operatorRegister.statusCode).toBe(403);
    const operatorList = await app.inject({ method: "GET", url: "/api/v1/devices", headers: { cookie: operator.cookie } });
    expect(operatorList.statusCode).toBe(403);

    const auditorRegister = await app.inject({
      method: "POST",
      url: "/api/v1/devices",
      headers: headers(auditor),
      payload: { platform: "web", name: "Auditor Browser" },
    });
    expect(auditorRegister.statusCode).toBe(403);

    const builderMe = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: builder.cookie } });
    expect(builderMe.statusCode).toBe(200);
    const builderPermissions = (builderMe.json() as { permissions: string[] }).permissions;
    expect(builderPermissions).toContain("device.register");
    expect(builderPermissions).toContain("notify.read");
    const operatorMe = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: operator.cookie } });
    const operatorPermissions = (operatorMe.json() as { permissions: string[] }).permissions;
    expect(operatorPermissions).not.toContain("device.register");
    expect(operatorPermissions).not.toContain("notify.read");
  });

  test("M6-NOTIFY self scope, tenant scope, cross-user 404 and idempotent read", async () => {
    const admin = await devLogin(app, email("m6-notify-admin"));
    const builder = await inviteRole(admin, "builder");
    const auditor = await inviteRole(admin, "auditor");
    const operator = await inviteRole(admin, "operator");

    const adminNotification = seedNotification(admin.orgId, admin.userId, { title: "Admin notice" });
    const builderNotification = seedNotification(admin.orgId, builder.userId, { title: "Builder notice" });

    const builderList = await app.inject({ method: "GET", url: "/api/v1/notifications", headers: { cookie: builder.cookie } });
    expect(builderList.statusCode).toBe(200);
    const builderIds = (builderList.json() as { items: Array<{ id: string; user_id?: string }> }).items.map((item) => item.id);
    expect(builderIds).toContain(builderNotification);
    expect(builderIds).not.toContain(adminNotification);

    const adminList = await app.inject({ method: "GET", url: "/api/v1/notifications", headers: { cookie: admin.cookie } });
    expect(adminList.statusCode).toBe(200);
    const adminPage = adminList.json() as { items: Array<{ id: string; user_id?: string }> };
    expect(adminPage.items.map((item) => item.id)).toContain(builderNotification);
    // Tenant-scope readers get user_id to disambiguate the feed.
    expect(adminPage.items.every((item) => typeof item.user_id === "string")).toBe(true);

    const auditorList = await app.inject({ method: "GET", url: "/api/v1/notifications", headers: { cookie: auditor.cookie } });
    expect(auditorList.statusCode).toBe(200);
    expect((auditorList.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toContain(builderNotification);

    const operatorList = await app.inject({ method: "GET", url: "/api/v1/notifications", headers: { cookie: operator.cookie } });
    expect(operatorList.statusCode).toBe(403);

    const crossUserRead = await app.inject({
      method: "POST",
      url: `/api/v1/notifications/${builderNotification}/read`,
      headers: headers(admin),
    });
    expect(crossUserRead.statusCode).toBe(404);

    const ownRead = await app.inject({
      method: "POST",
      url: `/api/v1/notifications/${builderNotification}/read`,
      headers: headers(builder),
    });
    expect(ownRead.statusCode).toBe(200);
    const firstReadAt = (ownRead.json() as { read_at: string }).read_at;
    expect(firstReadAt).toBeString();

    const secondRead = await app.inject({
      method: "POST",
      url: `/api/v1/notifications/${builderNotification}/read`,
      headers: headers(builder),
    });
    expect(secondRead.statusCode).toBe(200);
    expect((secondRead.json() as { read_at: string }).read_at).toBe(firstReadAt);

    const unread = await app.inject({
      method: "GET",
      url: "/api/v1/notifications?unread=1",
      headers: { cookie: builder.cookie },
    });
    expect(unread.statusCode).toBe(200);
    expect((unread.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).not.toContain(builderNotification);

    expect(auditCount("notification.read", builderNotification)).toBeGreaterThanOrEqual(1);

    const other = seedNotification(admin.orgId, builder.userId, { title: "Second notice" });
    const firstAll = await app.inject({
      method: "POST",
      url: "/api/v1/notifications/read-all",
      headers: headers(builder),
    });
    expect(firstAll.statusCode).toBe(200);
    expect((firstAll.json() as { updated: number }).updated).toBe(1);
    const secondAll = await app.inject({
      method: "POST",
      url: "/api/v1/notifications/read-all",
      headers: headers(builder),
    });
    expect(secondAll.statusCode).toBe(200);
    expect((secondAll.json() as { updated: number }).updated).toBe(0);
    const otherRow = harness.ctx.sqlite
      .query<{ read_at: number | null }, [string]>("SELECT read_at FROM notifications WHERE id = ?")
      .get(other);
    expect(otherRow?.read_at).not.toBeNull();
  });

  test("M6-APPROVAL aggregates pending app entitlements and MCP approvals with role scope", async () => {
    const admin = await devLogin(app, email("m6-approval-admin"));
    const builder = await inviteRole(admin, "builder");
    const auditor = await inviteRole(admin, "auditor");
    const viewer = await inviteRole(admin, "viewer");
    const teamId = defaultTeamId(admin.orgId);

    const appEntitlement = seedAppEntitlement(admin.orgId, builder.userId, teamId);
    const mcpApproval = seedMcpApproval(admin.orgId, teamId, builder.userId);

    const list = await app.inject({ method: "GET", url: "/api/v1/approvals", headers: { cookie: admin.cookie } });
    expect(list.statusCode).toBe(200);
    const page = list.json() as {
      items: Array<{ id: string; source: string; action_endpoint: string | null; resource: { id: string; name: string | null }; metadata: Record<string, unknown> }>;
      next_offset: number | null;
    };
    const byId = new Map(page.items.map((item) => [item.id, item]));
    expect(byId.has(appEntitlement.entitlementId)).toBe(true);
    expect(byId.has(mcpApproval)).toBe(true);
    expect(byId.get(appEntitlement.entitlementId)!.source).toBe("app_entitlement");
    expect(byId.get(appEntitlement.entitlementId)!.action_endpoint).toBe(
      `/api/v1/approvals/${appEntitlement.entitlementId}/decision`,
    );
    expect(byId.get(mcpApproval)!.action_endpoint).toBe(`/api/v1/approvals/${mcpApproval}/decision`);
    expect(byId.get(mcpApproval)!.source).toBe("mcp_tool");
    expect(byId.get(mcpApproval)!.metadata.tool_name).toBe("doc.write");

    const mcpOnly = await app.inject({
      method: "GET",
      url: "/api/v1/approvals?source=mcp_tool",
      headers: { cookie: admin.cookie },
    });
    expect(mcpOnly.statusCode).toBe(200);
    const mcpItems = (mcpOnly.json() as { items: Array<{ source: string }> }).items;
    expect(mcpItems).toHaveLength(1);
    expect(mcpItems[0]!.source).toBe("mcp_tool");

    const builderList = await app.inject({ method: "GET", url: "/api/v1/approvals", headers: { cookie: builder.cookie } });
    expect(builderList.statusCode).toBe(200);
    expect((builderList.json() as { items: Array<{ id: string }> }).items.map((item) => item.id).sort()).toEqual(
      [appEntitlement.entitlementId, mcpApproval].sort(),
    );

    const auditorList = await app.inject({ method: "GET", url: "/api/v1/approvals", headers: { cookie: auditor.cookie } });
    expect(auditorList.statusCode).toBe(200);
    expect((auditorList.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toContain(mcpApproval);

    const viewerList = await app.inject({ method: "GET", url: "/api/v1/approvals", headers: { cookie: viewer.cookie } });
    expect(viewerList.statusCode).toBe(403);

    const otherTenant = await devLogin(app, email("m6-approval-other"));
    const otherTeam = defaultTeamId(otherTenant.orgId);
    const otherEntitlement = seedAppEntitlement(otherTenant.orgId, otherTenant.userId, otherTeam);
    const isolated = await app.inject({ method: "GET", url: "/api/v1/approvals", headers: { cookie: admin.cookie } });
    expect((isolated.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).not.toContain(
      otherEntitlement.entitlementId,
    );

    const firstPage = await app.inject({ method: "GET", url: "/api/v1/approvals?limit=1", headers: { cookie: admin.cookie } });
    expect(firstPage.statusCode).toBe(200);
    expect((firstPage.json() as { items: unknown[]; next_offset: number | null }).next_offset).toBe(1);
    const secondPage = await app.inject({
      method: "GET",
      url: "/api/v1/approvals?limit=1&offset=1",
      headers: { cookie: admin.cookie },
    });
    expect(secondPage.statusCode).toBe(200);
    expect((secondPage.json() as { items: Array<{ id: string }> }).items[0]!.id).not.toBe(
      (firstPage.json() as { items: Array<{ id: string }> }).items[0]!.id,
    );
  });

  test("M6-APPROVAL-DECISION is idempotent, scoped, CSRF-protected and audited once", async () => {
    const admin = await devLogin(app, email("m6-decision-admin"));
    const teamAdmin = await inviteRole(admin, "team_admin");
    const builder = await inviteRole(admin, "builder");
    const secondBuilder = await inviteRole(admin, "builder");
    const auditor = await inviteRole(admin, "auditor");
    const defaultTeam = defaultTeamId(admin.orgId);
    await addTeamMember(admin, defaultTeam, teamAdmin, "team_admin");
    await addTeamMember(admin, defaultTeam, builder, "member");

    const appApproval = seedAppEntitlement(admin.orgId, builder.userId, defaultTeam);
    const selfAppApproval = seedAppEntitlement(admin.orgId, admin.userId, defaultTeam);
    const mcpApproval = seedMcpApproval(admin.orgId, defaultTeam, builder.userId);
    const mcpRejectApproval = seedMcpApproval(admin.orgId, defaultTeam, secondBuilder.userId);
    const selfMcpApproval = seedMcpApproval(admin.orgId, defaultTeam, admin.userId);
    const otherTeam = await createTeam(admin, "M6 other team");
    const otherTeamApp = seedAppEntitlement(admin.orgId, builder.userId, otherTeam);
    const otherTeamMcp = seedMcpApproval(admin.orgId, otherTeam, builder.userId);

    const listed = await app.inject({ method: "GET", url: "/api/v1/approvals", headers: { cookie: admin.cookie } });
    expect(listed.statusCode).toBe(200);
    const listedById = new Map(
      (listed.json() as { items: Array<{ id: string; action_endpoint: string | null }> }).items.map((item) => [item.id, item]),
    );
    for (const id of [appApproval.entitlementId, mcpApproval, mcpRejectApproval, selfAppApproval.entitlementId]) {
      expect(listedById.get(id)?.action_endpoint).toBe(`/api/v1/approvals/${id}/decision`);
    }

    const noCsrf = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${appApproval.entitlementId}/decision`,
      headers: { cookie: teamAdmin.cookie },
      payload: { source: "app_entitlement", decision: "approve" },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect((noCsrf.json() as ErrorBody).error.details?.reason).toBe("csrf");

    const builderDecision = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${appApproval.entitlementId}/decision`,
      headers: headers(builder),
      payload: { source: "app_entitlement", decision: "approve" },
    });
    expect(builderDecision.statusCode).toBe(403);

    const auditorDecision = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${appApproval.entitlementId}/decision`,
      headers: headers(auditor),
      payload: { source: "app_entitlement", decision: "reject" },
    });
    expect(auditorDecision.statusCode).toBe(403);

    const selfAppDecision = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${selfAppApproval.entitlementId}/decision`,
      headers: headers(admin),
      payload: { source: "app_entitlement", decision: "approve" },
    });
    expect(selfAppDecision.statusCode).toBe(403);
    expect((selfAppDecision.json() as ErrorBody).error.details?.reason).toBe("applicant_cannot_decide");

    const selfMcpDecision = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${selfMcpApproval}/decision`,
      headers: headers(admin),
      payload: { source: "mcp_tool", decision: "approve" },
    });
    expect(selfMcpDecision.statusCode).toBe(403);
    expect((selfMcpDecision.json() as ErrorBody).error.details?.reason).toBe("applicant_cannot_decide");

    const outOfScopeApp = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${otherTeamApp.entitlementId}/decision`,
      headers: headers(teamAdmin),
      payload: { source: "app_entitlement", decision: "approve" },
    });
    expect(outOfScopeApp.statusCode).toBe(403);
    expect((outOfScopeApp.json() as ErrorBody).error.details?.reason).toBe("team_scope");

    const outOfScopeMcp = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${otherTeamMcp}/decision`,
      headers: headers(teamAdmin),
      payload: { source: "mcp_tool", decision: "approve" },
    });
    expect(outOfScopeMcp.statusCode).toBe(403);
    expect((outOfScopeMcp.json() as ErrorBody).error.details?.reason).toBe("team_scope");

    const approvedApp = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${appApproval.entitlementId}/decision`,
      headers: headers(teamAdmin),
      payload: { source: "app_entitlement", decision: "approve", reason: "approved on mobile" },
    });
    expect(approvedApp.statusCode).toBe(200);
    expect(approvedApp.json()).toMatchObject({
      id: appApproval.entitlementId,
      source: "app_entitlement",
      status: "approved",
      changed: true,
      decided_by: teamAdmin.userId,
      comment: "approved on mobile",
    });

    const repeatedApp = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${appApproval.entitlementId}/decision`,
      headers: headers(teamAdmin),
      payload: { source: "app_entitlement", decision: "approve", reason: "retry" },
    });
    expect(repeatedApp.statusCode).toBe(200);
    expect(repeatedApp.json()).toMatchObject({
      status: "approved",
      changed: false,
      decided_by: teamAdmin.userId,
    });

    const conflictingApp = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${appApproval.entitlementId}/decision`,
      headers: headers(teamAdmin),
      payload: { source: "app_entitlement", decision: "reject" },
    });
    expect(conflictingApp.statusCode).toBe(409);
    expect((conflictingApp.json() as ErrorBody).error.reason).toBe("invalid_state_transition");
    expect(auditCount("approval.decided", appApproval.entitlementId)).toBe(1);

    const approvedMcp = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${mcpApproval}/decision`,
      headers: headers(admin),
      payload: { source: "mcp_tool", decision: "approve", reason: "one-time tool approval" },
    });
    expect(approvedMcp.statusCode).toBe(200);
    expect(approvedMcp.json()).toMatchObject({
      id: mcpApproval,
      source: "mcp_tool",
      status: "approved",
      changed: true,
      decided_by: admin.userId,
      comment: "one-time tool approval",
    });

    const repeatedMcp = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${mcpApproval}/decision`,
      headers: headers(admin),
      payload: { source: "mcp_tool", decision: "approve" },
    });
    expect(repeatedMcp.statusCode).toBe(200);
    expect(repeatedMcp.json()).toMatchObject({ status: "approved", changed: false });

    const conflictingMcp = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${mcpApproval}/decision`,
      headers: headers(admin),
      payload: { source: "mcp_tool", decision: "reject" },
    });
    expect(conflictingMcp.statusCode).toBe(409);
    expect((conflictingMcp.json() as ErrorBody).error.reason).toBe("invalid_state_transition");
    expect(auditCount("approval.decided", mcpApproval)).toBe(1);

    const mcpRow = harness.ctx.sqlite
      .query<{ status: string; decided_by: string | null }, [string]>("SELECT status, decided_by FROM approvals WHERE id = ?")
      .get(mcpApproval);
    expect(mcpRow).toEqual({ status: "approved", decided_by: admin.userId });
    expect(
      await findApprovedInvocationApproval(harness.ctx, admin.orgId, "tool-doc-write", builder.userId),
    ).toBe(mcpApproval);

    const rejectedMcp = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${mcpRejectApproval}/decision`,
      headers: headers(admin),
      payload: { source: "mcp_tool", decision: "reject", reason: "not needed" },
    });
    expect(rejectedMcp.statusCode).toBe(200);
    expect(rejectedMcp.json()).toMatchObject({ status: "rejected", changed: true });

    const repeatedReject = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${mcpRejectApproval}/decision`,
      headers: headers(admin),
      payload: { source: "mcp_tool", decision: "reject" },
    });
    expect(repeatedReject.statusCode).toBe(200);
    expect(repeatedReject.json()).toMatchObject({ status: "rejected", changed: false });
    expect(auditCount("approval.decided", mcpRejectApproval)).toBe(1);

    const otherTenant = await devLogin(app, email("m6-decision-other"));
    const crossTenantApp = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${appApproval.entitlementId}/decision`,
      headers: headers(otherTenant),
      payload: { source: "app_entitlement", decision: "approve" },
    });
    expect(crossTenantApp.statusCode).toBe(404);
    const crossTenantMcp = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${mcpApproval}/decision`,
      headers: headers(otherTenant),
      payload: { source: "mcp_tool", decision: "approve" },
    });
    expect(crossTenantMcp.statusCode).toBe(404);

    const finalList = await app.inject({ method: "GET", url: "/api/v1/approvals", headers: { cookie: admin.cookie } });
    const finalIds = (finalList.json() as { items: Array<{ id: string }> }).items.map((item) => item.id);
    expect(finalIds).not.toContain(appApproval.entitlementId);
    expect(finalIds).not.toContain(mcpApproval);
    expect(finalIds).not.toContain(mcpRejectApproval);
  });
});
