// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { devLogin, headers, setupHarness, type AuthSession, type TestHarness } from "./helpers/app";

/**
 * P0-M4c MCP connection/tool/policy/invocation control plane.
 *
 * The hub is a local mock so the assertions can prove: default deny, policy precedence, the
 * write-tool approval gate, ticketed invocation with stripped client headers, idempotent refresh,
 * cross-tenant 404 and cross-team 403 + authz.denied, and durable invocation/audit records.
 */

let harness: TestHarness;
let app: FastifyInstance;
let hub: ReturnType<typeof Bun.serve>;
let admin: AuthSession;
let builder: AuthSession;
let builderB: AuthSession;
let operator: AuthSession;
let auditor: AuthSession;
let viewer: AuthSession;

let lastRefreshBody: Record<string, unknown> | null = null;
let lastInvokeBody: Record<string, unknown> | null = null;
let lastInvokeHeaders: Record<string, string> = {};
let refreshMode: "ok" | "fail" = "ok";
let invokeMode: "ok" | "fail" = "ok";

const CATALOG = [
  { name: "search_docs", description: "检索文档", input_schema: { type: "object" }, access: "read", risk: "low" },
  { name: "read_doc", description: "读取文档", input_schema: { type: "object" }, access: "read", risk: "low" },
  { name: "write_doc", description: "写入文档", input_schema: { type: "object" }, access: "write", risk: "high" },
];

const email = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;
let connectionSeq = 0;

beforeAll(async () => {
  const keyPair = generateKeyPairSync("ed25519");
  const privateKeyPem = keyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  hub = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/internal/mcp/connections/tools") {
        lastRefreshBody = (await request.json()) as Record<string, unknown>;
        if (refreshMode === "fail") return Response.json({ error: { code: "upstream_error" } }, { status: 500 });
        return Response.json({ tools: CATALOG });
      }
      if (url.pathname === "/internal/mcp/tools/invoke") {
        lastInvokeBody = (await request.json()) as Record<string, unknown>;
        lastInvokeHeaders = {};
        request.headers.forEach((value, key) => {
          lastInvokeHeaders[key] = value;
        });
        if (invokeMode === "fail") return Response.json({ error: { code: "upstream_unavailable" } }, { status: 502 });
        return Response.json({ result: { content: [{ type: "text", text: "doc result" }], isError: false } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  harness = await setupHarness({
    MCP_HUB_URL: `http://127.0.0.1:${hub.port}`,
    MCP_INTERNAL_TOKEN: "test-mcp-internal-token",
    MCP_TICKET_PRIVATE_KEY: Buffer.from(privateKeyPem, "utf8").toString("base64"),
    MCP_TICKET_KID: "m4c-test-kid",
    MCP_TICKET_TTL_SECONDS: "300",
  });
  app = harness.app;
  admin = await devLogin(app, email("m4c-admin"));
  builder = await invite("builder");
  builderB = await invite("builder");
  operator = await invite("operator");
  auditor = await invite("auditor");
  viewer = await invite("viewer");
});

afterAll(async () => {
  await harness.close();
  hub.stop(true);
});

async function invite(role: "builder" | "operator" | "auditor" | "viewer"): Promise<AuthSession> {
  const address = email(`m4c-${role}`);
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/organizations/current/members",
    headers: headers(admin),
    payload: { email: address, role },
  });
  if (response.statusCode !== 201) throw new Error(`invite ${role} failed: ${response.statusCode} ${response.body}`);
  return devLogin(app, address);
}

async function createConnection(session: AuthSession, overrides: Record<string, unknown> = {}) {
  connectionSeq += 1;
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/mcp/connections",
    headers: headers(session),
    payload: {
      name: `doclib-${connectionSeq}-${crypto.randomUUID().slice(0, 6)}`,
      transport: "http",
      endpoint: "https://doclib.internal/mcp",
      auth_secret_ref: "env:DOCLIB_TOKEN",
      ...overrides,
    },
  });
  return response;
}

async function createRefreshedConnection(): Promise<{ connectionId: string; tools: Array<{ id: string; name: string; access: string }> }> {
  const created = await createConnection(admin);
  expect(created.statusCode).toBe(201);
  const connectionId = (created.json() as { id: string }).id;
  const refreshed = await app.inject({
    method: "POST",
    url: `/api/v1/mcp/connections/${connectionId}/refresh`,
    headers: headers(admin),
  });
  expect(refreshed.statusCode).toBe(200);
  const items = (refreshed.json() as { items: Array<{ id: string; name: string; access: string }> }).items;
  return { connectionId, tools: items };
}

async function setPolicy(toolId: string, body: Record<string, unknown>): Promise<void> {
  const response = await app.inject({
    method: "PUT",
    url: `/api/v1/mcp/tools/${toolId}/policy`,
    headers: headers(admin),
    payload: body,
  });
  expect(response.statusCode).toBe(200);
}

async function invoke(session: AuthSession, toolId: string, extra: Record<string, string> = {}, payload: Record<string, unknown> = { arguments: { query: "q" } }) {
  return app.inject({
    method: "POST",
    url: `/api/v1/mcp/tools/${toolId}/invoke`,
    headers: { ...headers(session), ...extra },
    payload,
  });
}

function sqliteCount(sql: string, params: Array<string | number> = []): number {
  const row = harness.ctx.sqlite.query<{ c: number }, Array<string | number>>(sql).get(...params);
  return Number(row?.c ?? 0);
}

function auditCount(action: string, actorId?: string): number {
  if (actorId) {
    return sqliteCount("SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND actor_id = ?", [action, actorId]);
  }
  return sqliteCount("SELECT COUNT(*) AS c FROM audit_logs WHERE action = ?", [action]);
}

function decodeTicket(token: string): Record<string, unknown> {
  const payload = token.split(".")[1]!;
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
}

describe("P0-M4c MCP connection control plane", () => {
  test("M4C-CONN-01 CRUD stores only a secret reference, redacts it, and audits writes", async () => {
    const created = await createConnection(admin);
    expect(created.statusCode).toBe(201);
    const body = created.json() as Record<string, unknown>;
    expect(body.auth_secret_ref).toBeUndefined();
    expect(body.auth_secret_ref_configured).toBe(true);
    expect(body.endpoint).toBeUndefined();
    expect(body.endpoint_configured).toBe(true);
    const connectionId = String(body.id);

    const list = await app.inject({ method: "GET", url: "/api/v1/mcp/connections", headers: { cookie: admin.cookie } });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toContain(connectionId);

    const patched = await app.inject({
      method: "PATCH",
      url: `/api/v1/mcp/connections/${connectionId}`,
      headers: headers(admin),
      payload: { state: "disabled" },
    });
    expect(patched.statusCode).toBe(200);
    expect((patched.json() as { state: string }).state).toBe("disabled");

    expect(auditCount("mcp.connection.created", admin.userId)).toBeGreaterThan(0);
    expect(auditCount("mcp.connection.updated", admin.userId)).toBeGreaterThan(0);

    const removed = await app.inject({ method: "DELETE", url: `/api/v1/mcp/connections/${connectionId}`, headers: headers(admin) });
    expect(removed.statusCode).toBe(204);
    expect(auditCount("mcp.connection.deleted", admin.userId)).toBeGreaterThan(0);
    const missing = await app.inject({
      method: "PATCH",
      url: `/api/v1/mcp/connections/${connectionId}`,
      headers: headers(admin),
      payload: { name: "gone" },
    });
    expect(missing.statusCode).toBe(404);
  });

  test("M4C-CONN-02 rejects a plaintext secret and non-admin writes", async () => {
    const plaintext = await createConnection(admin, { auth_secret_ref: "sk-live-plaintext" });
    expect(plaintext.statusCode).toBe(400);
    expect((plaintext.json() as { error: { code: string } }).error.code).toBe("validation_failed");

    const bareValue = await createConnection(admin, { auth_secret_ref: "raw-token-value" });
    expect(bareValue.statusCode).toBe(400);

    const byBuilder = await createConnection(builder);
    expect(byBuilder.statusCode).toBe(403);
  });

  test("M4C-REFRESH-01 refresh is idempotent and never fabricates tools", async () => {
    const first = await createRefreshedConnection();
    expect(first.tools.map((tool) => tool.name).sort()).toEqual(["read_doc", "search_docs", "write_doc"]);
    const second = await app.inject({
      method: "POST",
      url: `/api/v1/mcp/connections/${first.connectionId}/refresh`,
      headers: headers(admin),
    });
    expect(second.statusCode).toBe(200);
    const secondTools = (second.json() as { items: Array<{ id: string; name: string }> }).items;
    expect(secondTools.map((tool) => tool.id).sort()).toEqual(first.tools.map((tool) => tool.id).sort());
    expect(sqliteCount("SELECT COUNT(*) AS c FROM mcp_tools WHERE connection_id = ?", [first.connectionId])).toBe(3);
  });

  test("M4C-REFRESH-02 upstream failure returns 502 upstream_unavailable and stores nothing", async () => {
    const created = await createConnection(admin);
    const connectionId = (created.json() as { id: string }).id;
    refreshMode = "fail";
    try {
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/mcp/connections/${connectionId}/refresh`,
        headers: headers(admin),
      });
      expect(response.statusCode).toBe(502);
      expect((response.json() as { error: { code: string } }).error.code).toBe("upstream_unavailable");
      expect(sqliteCount("SELECT COUNT(*) AS c FROM mcp_tools WHERE connection_id = ?", [connectionId])).toBe(0);
    } finally {
      refreshMode = "ok";
    }
  });
});

describe("P0-M4c MCP tool authorization", () => {
  test("M4C-DENY-01 no policy means deny, even for a builder with mcp.tool.use", async () => {
    const { tools } = await createRefreshedConnection();
    const search = tools.find((tool) => tool.name === "search_docs")!;
    const response = await invoke(builder, search.id);
    expect(response.statusCode).toBe(403);
    expect((response.json() as { error: { code: string; details?: Record<string, unknown> } }).error.code).toBe("mcp_tool_denied");
    expect((response.json() as { error: { details?: Record<string, unknown> } }).error.details?.reason).toBe("no_policy");
    expect(
      sqliteCount("SELECT COUNT(*) AS c FROM mcp_tool_invocations WHERE tool_id = ? AND status = 'denied'", [search.id]),
    ).toBeGreaterThan(0);
    expect(auditCount("mcp.tool.invoked", builder.userId)).toBeGreaterThan(0);
  });

  test("M4C-DENY-02 org-level deny overrides a team allow", async () => {
    const { tools } = await createRefreshedConnection();
    const search = tools.find((tool) => tool.name === "search_docs")!;
    const team = await app.inject({ method: "POST", url: "/api/v1/teams", headers: headers(admin), payload: { name: `m4c-team-${crypto.randomUUID().slice(0, 6)}` } });
    const teamId = (team.json() as { id: string }).id;
    await app.inject({
      method: "POST",
      url: `/api/v1/teams/${teamId}/members`,
      headers: headers(admin),
      payload: { email: builder.email, role: "member" },
    });
    await setPolicy(search.id, { effect: "allow", scope: "team", subject_id: teamId });
    await setPolicy(search.id, { effect: "deny", scope: "org" });
    const response = await invoke(builder, search.id);
    expect(response.statusCode).toBe(403);
    expect((response.json() as { error: { code: string } }).error.code).toBe("mcp_tool_denied");
  });

  test("M4C-DENY-03 denied call on a role-scoped allow for another role", async () => {
    const { tools } = await createRefreshedConnection();
    const search = tools.find((tool) => tool.name === "search_docs")!;
    await setPolicy(search.id, { effect: "allow", scope: "role", subject_id: "operator" });
    const response = await invoke(builder, search.id);
    expect(response.statusCode).toBe(403);
    expect((response.json() as { error: { code: string } }).error.code).toBe("mcp_tool_denied");
  });

  test("M4C-ALLOW-01 allowed read call is ticketed, strips client x-oc headers, records invocation and audit", async () => {
    const { tools } = await createRefreshedConnection();
    const search = tools.find((tool) => tool.name === "search_docs")!;
    await setPolicy(search.id, { effect: "allow", scope: "org" });
    invokeMode = "ok";
    const response = await invoke(builder, search.id, { "x-oc-org-id": "evil-org", "x-oc-user-id": "evil-user" });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { status: string; result: unknown };
    expect(body.status).toBe("allowed");
    expect(body.result).toBeDefined();

    // client-controlled identity headers must not be forwarded to mcp-hub
    expect(Object.keys(lastInvokeHeaders).filter((key) => key.startsWith("x-oc-"))).toEqual([]);
    expect(lastInvokeHeaders["authorization"]).toStartWith("Bearer ");
    const ticket = lastInvokeHeaders["authorization"]!.slice("Bearer ".length);
    const claims = decodeTicket(ticket);
    expect(claims.org).toBe(builder.orgId);
    expect(claims.server_id).toBe(lastInvokeBody?.connection_id as string);
    expect(claims.server_version).toBe(search.id);
    expect(claims.scope).toEqual(["search_docs"]);
    expect(Number(claims.exp) - Number(claims.iat)).toBeLessThanOrEqual(60);

    expect(
      sqliteCount("SELECT COUNT(*) AS c FROM mcp_tool_invocations WHERE tool_id = ? AND status = 'allowed'", [search.id]),
    ).toBe(1);
    expect(
      sqliteCount(
        "SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'mcp.tool.invoked' AND actor_id = ? AND resource_id = ? AND outcome = 'success'",
        [builder.userId, search.id],
      ),
    ).toBe(1);
  });

  test("M4C-APPROVAL-01 ask returns 202 approval_required and leaves a pending record", async () => {
    const { tools } = await createRefreshedConnection();
    const read = tools.find((tool) => tool.name === "read_doc")!;
    await setPolicy(read.id, { effect: "ask", scope: "org" });
    const response = await invoke(builder, read.id);
    expect(response.statusCode).toBe(202);
    const body = response.json() as { status: string; approval_id: string };
    expect(body.status).toBe("approval_required");
    expect(body.approval_id).toBeString();
    expect(
      sqliteCount("SELECT COUNT(*) AS c FROM mcp_tool_invocations WHERE tool_id = ? AND status = 'approval_required'", [read.id]),
    ).toBe(1);
    expect(sqliteCount("SELECT COUNT(*) AS c FROM approvals WHERE subject_type = 'mcp_tool' AND subject_id = ? AND status = 'pending'", [read.id])).toBeGreaterThan(0);
  });

  test("M4C-APPROVAL-02 write tool with allow still needs an explicit approved record", async () => {
    const { tools } = await createRefreshedConnection();
    const write = tools.find((tool) => tool.name === "write_doc")!;
    await setPolicy(write.id, { effect: "allow", scope: "org" });
    const blocked = await invoke(builder, write.id);
    expect(blocked.statusCode).toBe(403);
    expect((blocked.json() as { error: { code: string } }).error.code).toBe("approval_required");
    const approvalId = (blocked.json() as { error: { details?: Record<string, unknown> } }).error.details?.approval_id as string;
    expect(approvalId).toBeString();
    expect(
      sqliteCount("SELECT COUNT(*) AS c FROM mcp_tool_invocations WHERE tool_id = ? AND status = 'approval_required'", [write.id]),
    ).toBe(1);

    // Simulate the P1 approval decision, then the same call succeeds.
    harness.ctx.sqlite
      .query("UPDATE approvals SET status = 'approved', decided_by = ?, decided_at = ? WHERE id = ?")
      .run(admin.userId, Date.now(), approvalId);
    const allowed = await invoke(builder, write.id);
    expect(allowed.statusCode).toBe(200);
    expect((allowed.json() as { status: string }).status).toBe("allowed");
  });

  test("M4C-UPSTREAM-01 upstream failure is a structured 502 and records an error, never an allow", async () => {
    const { tools } = await createRefreshedConnection();
    const search = tools.find((tool) => tool.name === "search_docs")!;
    await setPolicy(search.id, { effect: "allow", scope: "org" });
    invokeMode = "fail";
    try {
      const response = await invoke(builder, search.id);
      expect(response.statusCode).toBe(502);
      expect((response.json() as { error: { code: string } }).error.code).toBe("upstream_unavailable");
      expect(
        sqliteCount("SELECT COUNT(*) AS c FROM mcp_tool_invocations WHERE tool_id = ? AND status = 'error'", [search.id]),
      ).toBe(1);
    } finally {
      invokeMode = "ok";
    }
  });

  test("M4C-GRANT-01 operator has no mcp.tool.use and is denied", async () => {
    const { tools } = await createRefreshedConnection();
    const search = tools.find((tool) => tool.name === "search_docs")!;
    await setPolicy(search.id, { effect: "allow", scope: "org" });
    const response = await invoke(operator, search.id);
    expect(response.statusCode).toBe(403);
    expect((response.json() as { error: { details?: Record<string, unknown> } }).error.details?.reason).toBe("permission_missing");
  });

  test("M4C-POLICY-01 builder cannot manage policy", async () => {
    const { tools } = await createRefreshedConnection();
    const search = tools.find((tool) => tool.name === "search_docs")!;
    const response = await app.inject({
      method: "PUT",
      url: `/api/v1/mcp/tools/${search.id}/policy`,
      headers: headers(builder),
      payload: { effect: "allow", scope: "org" },
    });
    expect(response.statusCode).toBe(403);
    expect(auditCount("authz.denied", builder.userId)).toBeGreaterThan(0);
  });

  test("M4C-PERM-01 six-role matrix exposes the M4c keys as specified", async () => {
    const expected: Record<string, string[]> = {
      builder: ["mcp.connection.read", "mcp.tool.read", "mcp.tool.use"],
      operator: [],
      auditor: ["mcp.connection.read", "mcp.tool.read"],
      viewer: ["mcp.tool.read"],
    };
    for (const [role, keys] of Object.entries(expected)) {
      const session = role === "builder" ? builder : role === "operator" ? operator : role === "auditor" ? auditor : viewer;
      const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: session.cookie } });
      const permissions = (me.json() as { permissions: string[] }).permissions;
      for (const key of keys) expect(permissions).toContain(key);
      if (role === "operator") {
        expect(permissions).not.toContain("mcp.tool.use");
        expect(permissions).not.toContain("mcp.tool.read");
      }
      if (role === "auditor") expect(permissions).not.toContain("mcp.tool.use");
      if (role === "viewer") expect(permissions).not.toContain("mcp.tool.use");
    }
    const adminMe = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: admin.cookie } });
    const adminPermissions = (adminMe.json() as { permissions: string[] }).permissions;
    expect(adminPermissions).toContain("mcp.policy.manage");
    expect(adminPermissions).toContain("mcp.connection.manage");
  });
});

describe("P0-M4c tenant and team isolation", () => {
  test("M4C-TENANT-01 another tenant cannot see or mutate connections/tools (404)", async () => {
    const { connectionId, tools } = await createRefreshedConnection();
    const search = tools.find((tool) => tool.name === "search_docs")!;
    const other = await devLogin(app, email("m4c-other"));

    for (const response of [
      await app.inject({
        method: "PATCH",
        url: `/api/v1/mcp/connections/${connectionId}`,
        headers: headers(other),
        payload: { name: "hijack" },
      }),
      await app.inject({ method: "DELETE", url: `/api/v1/mcp/connections/${connectionId}`, headers: headers(other) }),
      await app.inject({ method: "POST", url: `/api/v1/mcp/connections/${connectionId}/refresh`, headers: headers(other) }),
      await invoke(other, search.id),
    ]) {
      expect(response.statusCode).toBe(404);
    }
  });

  test("M4C-TEAM-01 cross-team invocation is 403 with authz.denied", async () => {
    const team = await app.inject({
      method: "POST",
      url: "/api/v1/teams",
      headers: headers(admin),
      payload: { name: `m4c-cross-team-${crypto.randomUUID().slice(0, 6)}` },
    });
    const teamId = (team.json() as { id: string }).id;
    const created = await createConnection(admin, { team_id: teamId });
    expect(created.statusCode).toBe(201);
    const connectionId = (created.json() as { id: string }).id;
    const refreshed = await app.inject({
      method: "POST",
      url: `/api/v1/mcp/connections/${connectionId}/refresh`,
      headers: headers(admin),
    });
    const search = (refreshed.json() as { items: Array<{ id: string; name: string }> }).items.find((tool) => tool.name === "search_docs")!;
    await setPolicy(search.id, { effect: "allow", scope: "org" });

    const response = await invoke(builderB, search.id);
    expect(response.statusCode).toBe(403);
    expect((response.json() as { error: { details?: Record<string, unknown> } }).error.details?.reason).toBe("team_scope");
    expect(auditCount("authz.denied", builderB.userId)).toBeGreaterThan(0);
  });

  test("M4C-CSRF-01 invoke requires a CSRF token for cookie sessions", async () => {
    const { tools } = await createRefreshedConnection();
    const search = tools.find((tool) => tool.name === "search_docs")!;
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/mcp/tools/${search.id}/invoke`,
      headers: { cookie: builder.cookie },
      payload: { arguments: {} },
    });
    expect(response.statusCode).toBe(403);
  });
});
