// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { devLogin, headers, setupHarness, type TestHarness } from "./helpers/app";

let harness: TestHarness;
let app: FastifyInstance;
beforeAll(async () => {
  harness = await setupHarness();
  app = harness.app;
});
afterAll(async () => {
  await harness.close();
});

describe("DESKTOP / OpenDream Code", () => {
  test("配对 → 设备 token → bootstrap 模型/MCP → 设备管理", async () => {
    const session = await devLogin(app, `desktop-${Date.now()}@example.com`);
    const auth = { ...headers(session), cookie: session.cookie };
    const pairing = await app.inject({ method: "POST", url: "/api/v1/desktop/pairings", headers: auth, payload: { name: "E2E PC" } });
    expect(pairing.statusCode).toBe(201);
    const code = (pairing.json() as { code: string }).code;
    expect(code).toMatch(/^OD-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const claim = await app.inject({ method: "POST", url: "/api/v1/desktop/pairings/claim", payload: { code, name: "E2E PC", platform: "win32" } });
    expect(claim.statusCode).toBe(201);
    const token = (claim.json() as { token: string }).token;
    expect(token.startsWith("odc_")).toBe(true);

    const bootstrap = await app.inject({ method: "GET", url: "/api/v1/desktop/bootstrap?workspace_dir=C%3A%5Cwork", headers: { authorization: `Bearer ${token}` } });
    if (bootstrap.statusCode !== 200) throw new Error(`BOOTSTRAP ${bootstrap.statusCode} ${bootstrap.body}`);
    const body = bootstrap.json() as { opencode: { mcp: Record<string, { type: string; command?: string[] }> }; engine: { mode: string } };
    expect(body.engine.mode).toBe("dual");
    const filesystem = body.opencode.mcp.filesystem!;
    expect(filesystem.type).toBe("local");
    expect(filesystem.command?.join(" ")).toContain("server-filesystem");

    const devices = await app.inject({ method: "GET", url: "/api/v1/desktop/devices", headers: { cookie: session.cookie } });
    expect(devices.statusCode).toBe(200);
    const id = (devices.json() as { items: Array<{ id: string }> }).items[0]!.id;
    const revoke = await app.inject({ method: "DELETE", url: `/api/v1/desktop/devices/${id}`, headers: auth });
    expect(revoke.statusCode).toBe(204);
    const denied = await app.inject({ method: "GET", url: "/api/v1/desktop/bootstrap", headers: { authorization: `Bearer ${token}` } });
    expect(denied.statusCode).toBe(401);
  });

  test("设备 token 只读工作台：tasks / approvals / notifications 真实读，撤销后 401", async () => {
    const session = await devLogin(app, `desktop-wb-${Date.now()}@example.com`);
    const auth = { ...headers(session), cookie: session.cookie };
    const pairing = await app.inject({ method: "POST", url: "/api/v1/desktop/pairings", headers: auth, payload: { name: "Workbench PC" } });
    expect(pairing.statusCode).toBe(201);
    const code = (pairing.json() as { code: string }).code;
    const claim = await app.inject({ method: "POST", url: "/api/v1/desktop/pairings/claim", payload: { code, name: "Workbench PC", platform: "win32" } });
    expect(claim.statusCode).toBe(201);
    const claimBody = claim.json() as { token: string; device_id: string; user_id: string; org_id: string };
    const deviceAuth = { authorization: `Bearer ${claimBody.token}` };
    expect(claimBody.user_id).toBe(session.userId);

    // Seed one real notification for the device owner so the feed is non-empty.
    const noteId = crypto.randomUUID();
    harness.ctx.sqlite
      .query(
        `INSERT INTO notifications (id, org_id, user_id, kind, title, body, ref, read_at, created_at)
         VALUES (?, ?, ?, 'task', 'Task done', 'body', '{"task_id":"t1"}', NULL, ?)`,
      )
      .run(noteId, claimBody.org_id, claimBody.user_id, Date.now());

    const notifications = await app.inject({ method: "GET", url: "/api/v1/notifications", headers: deviceAuth });
    expect(notifications.statusCode).toBe(200);
    const noteItems = (notifications.json() as { items: Array<{ id: string }> }).items;
    expect(noteItems.map((item) => item.id)).toContain(noteId);

    const tasks = await app.inject({ method: "GET", url: "/api/v1/tasks", headers: deviceAuth });
    expect(tasks.statusCode).toBe(200);
    expect((tasks.json() as { items: unknown[] }).items).toEqual([]);

    const approvals = await app.inject({ method: "GET", url: "/api/v1/approvals", headers: deviceAuth });
    expect(approvals.statusCode).toBe(200);
    expect((approvals.json() as { items: unknown[] }).items).toEqual([]);

    // A non-device bearer must not be able to read the workbench.
    const bogus = await app.inject({ method: "GET", url: "/api/v1/tasks", headers: { authorization: "Bearer odc_bogus-token" } });
    expect(bogus.statusCode).toBe(401);

    const revoke = await app.inject({ method: "DELETE", url: `/api/v1/desktop/devices/${claimBody.device_id}`, headers: auth });
    expect(revoke.statusCode).toBe(204);

    const denied = await app.inject({ method: "GET", url: "/api/v1/notifications", headers: deviceAuth });
    expect(denied.statusCode).toBe(401);
  });
});
