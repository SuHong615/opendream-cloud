// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { describe, expect, mock, test } from "bun:test";
import React from "react";
import { act } from "react-test-renderer";
import type { DeviceItem, DeviceRegisterResponse, DeviceRevokeResponse, OffsetPage } from "../src/api/types";
import { apiError, deferred, makeApi, MemoryStore } from "./helpers/api";
import { device, makeMe, registeredDevice } from "./helpers/fixtures";
import { hasTestId, installNativeMocks, press, render, settle, textOf, typeText } from "./helpers/ui";

installNativeMocks();
const { DevicesScreen } = await import("../src/screens/DevicesScreen");

type DevicePage = OffsetPage<DeviceItem>;

function page(items: DeviceItem[]): DevicePage {
  return { items, next_offset: null };
}

function revokeResponse(): DeviceRevokeResponse {
  const own = device({ id: "own", org_id: "00000000-0000-4000-8000-000000000010", user_id: "00000000-0000-4000-8000-000000000001" });
  return { device: own as DeviceRevokeResponse["device"], sessions_revoked: 1 };
}

const revokeDevice = mock(async (_id: string): Promise<DeviceRevokeResponse> => revokeResponse());

describe("DevicesScreen", () => {
  test("blocks registration when device.register is missing", async () => {
    const listDevices = mock(async () => page([]));
    const renderer = await render(
      <DevicesScreen
        api={makeApi({ listDevices })}
        me={makeMe({ permissions: [], activeRole: "viewer" })}
        store={new MemoryStore()}
        defaultDeviceName="Phone"
        onDeviceRevoked={async () => undefined}
      />,
    );
    expect(hasTestId(renderer, "device-register-blocked")).toBe(true);
    expect(textOf(renderer)).toContain("device.register");
    expect(hasTestId(renderer, "device-register")).toBe(false);
  });

  test("renders loading, then real device rows with the revoke control scoped per role", async () => {
    const first = deferred<DevicePage>();
    const listDevices = mock(async (): Promise<DevicePage> => first.promise);
    const renderer = await render(
      <DevicesScreen
        api={makeApi({ listDevices })}
        me={makeMe()}
        store={new MemoryStore()}
        defaultDeviceName="Phone"
        onDeviceRevoked={async () => undefined}
      />,
    );
    expect(hasTestId(renderer, "state-loading")).toBe(true);

    const own = device({ id: "own", user_id: "00000000-0000-4000-8000-000000000001" });
    const other = device({ id: "other", user_id: "00000000-0000-4000-8000-000000000002" });
    await act(async () => {
      first.resolve(page([own, other]));
    });
    await settle();

    expect(hasTestId(renderer, "device-own")).toBe(true);
    expect(hasTestId(renderer, "device-other")).toBe(true);
    expect(textOf(renderer)).toContain("设备（2）");
    expect(textOf(renderer)).toContain("活跃");
    expect(hasTestId(renderer, "device-revoke-own")).toBe(true);
    expect(hasTestId(renderer, "device-revoke-other")).toBe(true);

    const member = await render(
      <DevicesScreen
        api={makeApi({ listDevices: mock(async () => page([other])) })}
        me={makeMe({ activeRole: "team_admin", permissions: ["device.register"] })}
        store={new MemoryStore()}
        defaultDeviceName="Phone"
        onDeviceRevoked={async () => undefined}
      />,
    );
    expect(hasTestId(member, "device-revoke-other")).toBe(false);
    expect(hasTestId(member, "device-revoke-blocked-other")).toBe(true);
    expect(textOf(member)).toContain("device.manage");
  });

  test("registers this device, shows the one-time pairing code, and refreshes the list", async () => {
    const listDevices = mock(async () => page([device({ id: "own" })]));
    const registerDevice = mock(async (_name: string): Promise<DeviceRegisterResponse> =>
      registeredDevice({ name: "My Phone" }),
    );
    const renderer = await render(
      <DevicesScreen
        api={makeApi({ listDevices, registerDevice, revokeDevice })}
        me={makeMe()}
        store={new MemoryStore()}
        defaultDeviceName="My Phone"
        onDeviceRevoked={async () => undefined}
      />,
    );

    await typeText(renderer, "device-name", "My Phone");
    await press(renderer, "device-register");

    expect(registerDevice).toHaveBeenCalledTimes(1);
    expect(registerDevice).toHaveBeenCalledWith("My Phone");
    expect(hasTestId(renderer, "pairing-result")).toBe(true);
    expect(textOf(renderer)).toContain("PAIR-123456");
    expect(textOf(renderer)).toContain("设备“My Phone”已注册。");
    expect(listDevices).toHaveBeenCalledTimes(2);
  });

  test("maps a forbidden registration to the permission state", async () => {
    const listDevices = mock(async () => page([]));
    const registerDevice = mock(async (_name: string): Promise<DeviceRegisterResponse> => {
      throw apiError(403, "forbidden", "缺少权限", { details: { permission: "device.register" } });
    });
    const renderer = await render(
      <DevicesScreen
        api={makeApi({ listDevices, registerDevice })}
        me={makeMe()}
        store={new MemoryStore()}
        defaultDeviceName="Phone"
        onDeviceRevoked={async () => undefined}
      />,
    );

    await press(renderer, "device-register");
    const text = textOf(renderer);
    expect(text).toContain("权限不足");
    expect(text).toContain("device.register");
    expect(registerDevice).toHaveBeenCalledWith("Phone");
  });

  test("revoking the device registered on this machine triggers the session-revoked callback", async () => {
    const own = device({ id: "own", user_id: "00000000-0000-4000-8000-000000000001" });
    const store = new MemoryStore();
    store.values.set(
      "opendream.mobile.session_devices",
      JSON.stringify([{ id: "own", name: "Phone", orgId: "00000000-0000-4000-8000-000000000010", userId: "00000000-0000-4000-8000-000000000001", registeredAt: "2026-12-22T08:00:00.000Z" }]),
    );
    const onDeviceRevoked = mock(async (_name: string): Promise<void> => undefined);
    const renderer = await render(
      <DevicesScreen
        api={makeApi({ listDevices: mock(async () => page([own])), revokeDevice })}
        me={makeMe()}
        store={store}
        defaultDeviceName="Phone"
        onDeviceRevoked={onDeviceRevoked}
      />,
    );

    await press(renderer, "device-revoke-own");
    expect(revokeDevice).toHaveBeenCalledWith("own");
    expect(onDeviceRevoked).toHaveBeenCalledTimes(1);
    expect(onDeviceRevoked).toHaveBeenCalledWith("Test Phone");
    expect(await store.getItemAsync("opendream.mobile.session_devices")).toBeNull();
  });

  test("shows the empty state and exposes list errors with retry", async () => {
    const empty = await render(
      <DevicesScreen
        api={makeApi({ listDevices: mock(async () => page([])) })}
        me={makeMe()}
        store={new MemoryStore()}
        defaultDeviceName="Phone"
        onDeviceRevoked={async () => undefined}
      />,
    );
    expect(textOf(empty)).toContain("暂无设备");

    let calls = 0;
    const listDevices = mock(async (): Promise<DevicePage> => {
      calls += 1;
      if (calls === 1) throw apiError(503, "unavailable", "control-plane unavailable");
      return page([device({ id: "device-after-retry" })]);
    });
    const renderer = await render(
      <DevicesScreen
        api={makeApi({ listDevices })}
        me={makeMe()}
        store={new MemoryStore()}
        defaultDeviceName="Phone"
        onDeviceRevoked={async () => undefined}
      />,
    );
    expect(textOf(renderer)).toContain("设备列表加载失败");
    expect(textOf(renderer)).toContain("control-plane unavailable");
    await press(renderer, "state-retry");
    expect(hasTestId(renderer, "device-device-after-retry")).toBe(true);
  });
});
