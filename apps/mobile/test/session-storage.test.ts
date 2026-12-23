// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { describe, expect, test } from "bun:test";
import {
  approvalDecisionPermission,
  canDecideApproval,
  canRegisterDevice,
  canRevokeDevice,
  decisionNotice,
  hasPermission,
  isOwnDevice,
  isOwnUserRow,
} from "../src/auth/session";
import {
  STORAGE_KEYS,
  addSessionDevice,
  clearCsrfToken,
  clearRevokedMarker,
  clearSessionDevices,
  readCsrfToken,
  readRevokedMarker,
  readSessionDevices,
  writeCsrfToken,
  writeRevokedMarker,
  writeSessionDevices,
  type SessionDevice,
} from "../src/auth/storage";
import { MemoryStore } from "./helpers/api";
import { OTHER_USER_ID, ORG_ID, USER_ID, device, makeMe } from "./helpers/fixtures";

describe("session permission helpers", () => {
  test("hasPermission checks the real /me permission list", () => {
    const me = makeMe({ permissions: ["notify.read", "work.task.read"] });
    expect(hasPermission(me, "notify.read")).toBe(true);
    expect(hasPermission(me, "device.manage")).toBe(false);
  });

  test("isOwnDevice and isOwnUserRow treat omitted user_id as the current principal", () => {
    const me = makeMe();
    expect(isOwnDevice(me, { user_id: undefined })).toBe(true);
    expect(isOwnDevice(me, { user_id: USER_ID })).toBe(true);
    expect(isOwnDevice(me, { user_id: OTHER_USER_ID })).toBe(false);
    expect(isOwnUserRow(me, {})).toBe(true);
    expect(isOwnUserRow(me, { user_id: USER_ID })).toBe(true);
    expect(isOwnUserRow(me, { user_id: OTHER_USER_ID })).toBe(false);
  });

  test("canRegisterDevice requires device.register and returns a reason otherwise", () => {
    expect(canRegisterDevice(makeMe({ permissions: ["device.register"] }))).toEqual({ allowed: true });
    const denied = canRegisterDevice(makeMe({ permissions: [], activeRole: "operator" }));
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toContain("device.register");
  });

  test("canRevokeDevice allows own active devices, others only with device.manage, and never revoked ones", () => {
    const admin = makeMe();
    expect(canRevokeDevice(admin, device({ id: "own", user_id: USER_ID, state: "active" }))).toEqual({ allowed: true });
    expect(canRevokeDevice(admin, device({ id: "other", user_id: OTHER_USER_ID, state: "active" }))).toEqual({
      allowed: true,
    });

    const member = makeMe({ activeRole: "team_admin", permissions: ["approval.decide"] });
    expect(canRevokeDevice(member, device({ id: "own", user_id: USER_ID, state: "active" }))).toEqual({ allowed: true });
    expect(canRevokeDevice(member, device({ id: "own-scoped", user_id: undefined, state: "active" }))).toEqual({
      allowed: true,
    });
    const deniedOther = canRevokeDevice(member, device({ id: "other", user_id: OTHER_USER_ID, state: "active" }));
    expect(deniedOther.allowed).toBe(false);
    expect(deniedOther.reason).toContain("device.manage");

    const revoked = canRevokeDevice(admin, device({ id: "gone", user_id: USER_ID, state: "revoked" }));
    expect(revoked.allowed).toBe(false);
    expect(revoked.reason).toContain("已撤销");
  });

  test("canDecideApproval enforces approval.decide, no self-review and the source permission", () => {
    const full = makeMe();
    expect(approvalDecisionPermission("app_entitlement")).toBe("app.entitlement.approve");
    expect(approvalDecisionPermission("mcp_tool")).toBe("mcp.tool.approve");

    expect(canDecideApproval(full, { source: "app_entitlement", requested_by: OTHER_USER_ID })).toEqual({
      allowed: true,
    });
    expect(canDecideApproval(full, { source: "mcp_tool", requested_by: OTHER_USER_ID })).toEqual({ allowed: true });

    const noDecide = makeMe({ permissions: ["app.entitlement.approve"], activeRole: "builder" });
    const missingDecide = canDecideApproval(noDecide, { source: "app_entitlement", requested_by: OTHER_USER_ID });
    expect(missingDecide.allowed).toBe(false);
    expect(missingDecide.reason).toContain("approval.decide");

    const self = canDecideApproval(full, { source: "app_entitlement", requested_by: USER_ID });
    expect(self.allowed).toBe(false);
    expect(self.reason).toContain("不能审批自己发起的申请");

    const partial = makeMe({
      activeRole: "team_admin",
      permissions: ["approval.decide", "app.entitlement.approve"],
    });
    const missingSource = canDecideApproval(partial, { source: "mcp_tool", requested_by: OTHER_USER_ID });
    expect(missingSource.allowed).toBe(false);
    expect(missingSource.reason).toContain("mcp.tool.approve");
  });

  test("decisionNotice reports server-confirmed changes and idempotent repeats", () => {
    expect(decisionNotice({ status: "approved", changed: true })).toBe("已批准该申请。");
    expect(decisionNotice({ status: "rejected", changed: true })).toBe("已拒绝该申请。");
    expect(decisionNotice({ status: "approved", changed: false })).toBe("该申请已经是“批准”状态；重复提交未改变记录。");
    expect(decisionNotice({ status: "rejected", changed: false })).toBe("该申请已经是“拒绝”状态；重复提交未改变记录。");
  });
});

describe("non-cookie storage", () => {
  test("stores, reads and clears the CSRF token", async () => {
    const store = new MemoryStore();
    expect(await readCsrfToken(store)).toBeNull();
    await writeCsrfToken(store, "");
    expect(store.values.has(STORAGE_KEYS.csrfToken)).toBe(false);
    await writeCsrfToken(store, "csrf-1");
    expect(await readCsrfToken(store)).toBe("csrf-1");
    await clearCsrfToken(store);
    expect(await readCsrfToken(store)).toBeNull();
  });

  test("never persists session cookies or pairing codes under the CSRF key", async () => {
    const store = new MemoryStore();
    await writeCsrfToken(store, "csrf-2");
    expect(JSON.stringify([...store.values.entries()])).not.toContain("cookie");
    expect(STORAGE_KEYS).toEqual({
      csrfToken: "opendream.mobile.csrf_token",
      sessionDevices: "opendream.mobile.session_devices",
      revokedMarker: "opendream.mobile.revoked_device",
    });
  });

  test("persists only the current device metadata fields and ignores malformed entries", async () => {
    const store = new MemoryStore();
    const first: SessionDevice = {
      id: "device-1",
      name: "Phone",
      orgId: ORG_ID,
      userId: USER_ID,
      registeredAt: "2026-12-22T08:00:00.000Z",
    };

    expect(await readSessionDevices(store)).toEqual([]);
    const afterAdd = await addSessionDevice(store, first);
    expect(afterAdd).toEqual([first]);
    expect(await readSessionDevices(store)).toEqual([first]);

    const updated: SessionDevice = { ...first, name: "Phone Renamed" };
    const afterUpdate = await addSessionDevice(store, updated);
    expect(afterUpdate).toEqual([updated]);

    const second: SessionDevice = { ...first, id: "device-2", name: "Tablet" };
    expect(await addSessionDevice(store, second)).toEqual([second, updated]);

    await store.setItemAsync(
      STORAGE_KEYS.sessionDevices,
      JSON.stringify([{ id: "bad" }, null, "string", { ...first, id: "device-valid" }]),
    );
    expect(await readSessionDevices(store)).toEqual([{ ...first, id: "device-valid" }]);

    await store.setItemAsync(STORAGE_KEYS.sessionDevices, "{not-json");
    expect(await readSessionDevices(store)).toEqual([]);

    await store.setItemAsync(STORAGE_KEYS.sessionDevices, JSON.stringify({ id: "not-an-array" }));
    expect(await readSessionDevices(store)).toEqual([]);

    await writeSessionDevices(store, []);
    expect(store.values.has(STORAGE_KEYS.sessionDevices)).toBe(false);

    await writeSessionDevices(store, [first]);
    await clearSessionDevices(store);
    expect(store.values.has(STORAGE_KEYS.sessionDevices)).toBe(false);
  });

  test("stores and clears the revoked-device marker with a strict shape", async () => {
    const store = new MemoryStore();
    expect(await readRevokedMarker(store)).toBeNull();

    await writeRevokedMarker(store, { deviceName: "Test Phone", revokedAt: "2026-12-22T08:05:00.000Z" });
    expect(await readRevokedMarker(store)).toEqual({
      deviceName: "Test Phone",
      revokedAt: "2026-12-22T08:05:00.000Z",
    });

    await store.setItemAsync(STORAGE_KEYS.revokedMarker, JSON.stringify({ deviceName: 42, revokedAt: "2026-12-22T08:05:00.000Z" }));
    expect(await readRevokedMarker(store)).toEqual({ deviceName: null, revokedAt: "2026-12-22T08:05:00.000Z" });

    await store.setItemAsync(STORAGE_KEYS.revokedMarker, JSON.stringify({ deviceName: "x" }));
    expect(await readRevokedMarker(store)).toBeNull();

    await store.setItemAsync(STORAGE_KEYS.revokedMarker, "{broken");
    expect(await readRevokedMarker(store)).toBeNull();

    await writeRevokedMarker(store, { deviceName: null, revokedAt: "2026-12-22T08:06:00.000Z" });
    await clearRevokedMarker(store);
    expect(await readRevokedMarker(store)).toBeNull();
  });
});
