// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import type { AppContext } from "../src/context";
import { setupHarness, type Harness } from "./helpers";

/**
 * P0-M4c hub-side boundary: mcp-hub only accepts a ticketed invocation whose org/connection/tool
 * match the signed claims, and catalogue refresh is token-gated. The control plane is the only
 * authorization authority; the hub re-verifies the ticket instead of trusting request fields.
 */

const INTERNAL_TOKEN = "m4c-internal-token";
const ORG_ID = "00000000-0000-4000-8000-000000000001";
const CONNECTION_ID = "conn-1";
const TOOL_ID = "tool-1";
const TOOL_NAME = "search_docs";

let harness: Harness;
let app: FastifyInstance;
let ctx: AppContext;
let upstream: ReturnType<typeof Bun.serve>;
let lastUpstreamCall: Record<string, unknown> | null = null;

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { method?: string };
      if (body.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: "m4c-tools-list",
          result: {
            tools: [
              { name: "search_docs", description: "检索", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
              { name: "write_doc", description: "写入", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
            ],
          },
        });
      }
      lastUpstreamCall = body as Record<string, unknown>;
      return Response.json({ jsonrpc: "2.0", id: "m4c-invoke", result: { content: [{ type: "text", text: "ok" }] } });
    },
  });
  harness = setupHarness({
    HEALTH_INTERVAL_MS: 0,
    MCP_INTERNAL_TOKEN: INTERNAL_TOKEN,
    PROXY_MODE: "http",
  });
  app = harness.app;
  ctx = harness.ctx;
});

afterAll(async () => {
  await harness.close();
  upstream.stop(true);
});

function ticket(input: { org?: string; connectionId?: string; toolId?: string; scope?: string[] } = {}): string {
  return ctx.tickets.issue({
    aud: `mcp:org:acme`,
    sub: "user-1",
    org: input.org ?? ORG_ID,
    org_slug: "acme",
    binding_id: input.connectionId ?? CONNECTION_ID,
    server_id: input.connectionId ?? CONNECTION_ID,
    server_version: input.toolId ?? TOOL_ID,
    scope: input.scope ?? [TOOL_NAME],
  }).ticket;
}

function invoke(body: Record<string, unknown>, token: string) {
  return app.inject({
    method: "POST",
    url: "/internal/mcp/tools/invoke",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    payload: {
      org_id: ORG_ID,
      connection_id: CONNECTION_ID,
      tool_id: TOOL_ID,
      tool_name: TOOL_NAME,
      endpoint: `http://127.0.0.1:${upstream.port}/mcp`,
      transport: "http",
      arguments: { query: "q" },
      ...body,
    },
  });
}

describe("P0-M4c hub gateway boundary", () => {
  test("M4C-HUB-01 catalogue refresh is internal-token gated and maps read/write access", async () => {
    const unauthorized = await app.inject({
      method: "POST",
      url: "/internal/mcp/connections/tools",
      payload: { connection_id: CONNECTION_ID, transport: "http", endpoint: `http://127.0.0.1:${upstream.port}/mcp` },
    });
    expect(unauthorized.statusCode).toBe(401);

    const response = await app.inject({
      method: "POST",
      url: "/internal/mcp/connections/tools",
      headers: { "x-oc-internal-token": INTERNAL_TOKEN },
      payload: { connection_id: CONNECTION_ID, transport: "http", endpoint: `http://127.0.0.1:${upstream.port}/mcp`, auth_secret_ref: null },
    });
    expect(response.statusCode).toBe(200);
    const tools = (response.json() as { tools: Array<{ name: string; access: string; risk: string }> }).tools;
    expect(tools.find((tool) => tool.name === "search_docs")).toMatchObject({ access: "read", risk: "low" });
    expect(tools.find((tool) => tool.name === "write_doc")).toMatchObject({ access: "write", risk: "high" });
  });

  test("M4C-HUB-02 upstream failure is a 502, never a fabricated catalogue", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/internal/mcp/connections/tools",
      headers: { "x-oc-internal-token": INTERNAL_TOKEN },
      payload: { connection_id: CONNECTION_ID, transport: "http", endpoint: "http://127.0.0.1:1/mcp" },
    });
    expect(response.statusCode).toBe(502);
  });

  test("M4C-HUB-03 valid ticket invokes the upstream and forwards the tool name", async () => {
    lastUpstreamCall = null;
    const response = await invoke({}, ticket());
    expect(response.statusCode).toBe(200);
    expect((response.json() as { result: unknown }).result).toBeDefined();
    const call = lastUpstreamCall as unknown as { params?: { name?: string } } | null;
    expect(call?.params?.name).toBe(TOOL_NAME);
  });

  test("M4C-HUB-04 ticket must match org/connection/tool/scope", async () => {
    const wrongOrg = await invoke({}, ticket({ org: "00000000-0000-4000-8000-000000000099" }));
    expect(wrongOrg.statusCode).toBe(403);
    const wrongConnection = await invoke({}, ticket({ connectionId: "conn-2" }));
    expect(wrongConnection.statusCode).toBe(403);
    const wrongTool = await invoke({}, ticket({ toolId: "tool-2" }));
    expect(wrongTool.statusCode).toBe(403);
    const wrongScope = await invoke({}, ticket({ scope: ["other_tool"] }));
    expect(wrongScope.statusCode).toBe(403);
  });

  test("M4C-HUB-05 unsigned or malformed ticket is 401", async () => {
    const response = await invoke({}, "not-a-ticket");
    expect(response.statusCode).toBe(401);
  });
});
