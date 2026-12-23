// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

/**
 * Local non-cookie state. Session cookies stay in the native platform cookie jar (HttpOnly) and
 * are never written to SecureStore or bundled into JS.
 */
export interface KeyValueStore {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

export const STORAGE_KEYS = {
  csrfToken: "opendream.mobile.csrf_token",
  sessionDevices: "opendream.mobile.session_devices",
  revokedMarker: "opendream.mobile.revoked_device",
} as const;

export interface SessionDevice {
  id: string;
  name: string;
  orgId: string;
  userId: string;
  registeredAt: string;
}

export interface RevokedDeviceMarker {
  deviceName: string | null;
  revokedAt: string;
}

async function readJson(store: KeyValueStore, key: string): Promise<unknown> {
  const raw = await store.getItemAsync(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export async function readCsrfToken(store: KeyValueStore): Promise<string | null> {
  const value = await store.getItemAsync(STORAGE_KEYS.csrfToken);
  return value && value.trim().length > 0 ? value : null;
}

export async function writeCsrfToken(store: KeyValueStore, token: string): Promise<void> {
  if (!token) return;
  await store.setItemAsync(STORAGE_KEYS.csrfToken, token);
}

export async function clearCsrfToken(store: KeyValueStore): Promise<void> {
  await store.deleteItemAsync(STORAGE_KEYS.csrfToken);
}

export async function readSessionDevices(store: KeyValueStore): Promise<SessionDevice[]> {
  const value = await readJson(store, STORAGE_KEYS.sessionDevices);
  if (!Array.isArray(value)) return [];
  const devices: SessionDevice[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (
      typeof record.id === "string" &&
      typeof record.name === "string" &&
      typeof record.orgId === "string" &&
      typeof record.userId === "string" &&
      typeof record.registeredAt === "string"
    ) {
      devices.push({
        id: record.id,
        name: record.name,
        orgId: record.orgId,
        userId: record.userId,
        registeredAt: record.registeredAt,
      });
    }
  }
  return devices;
}

export async function writeSessionDevices(store: KeyValueStore, devices: SessionDevice[]): Promise<void> {
  if (devices.length === 0) {
    await store.deleteItemAsync(STORAGE_KEYS.sessionDevices);
    return;
  }
  await store.setItemAsync(STORAGE_KEYS.sessionDevices, JSON.stringify(devices));
}

export async function addSessionDevice(store: KeyValueStore, device: SessionDevice): Promise<SessionDevice[]> {
  const existing = await readSessionDevices(store);
  const next = [device, ...existing.filter((item) => item.id !== device.id)];
  await writeSessionDevices(store, next);
  return next;
}

export async function clearSessionDevices(store: KeyValueStore): Promise<void> {
  await store.deleteItemAsync(STORAGE_KEYS.sessionDevices);
}

export async function readRevokedMarker(store: KeyValueStore): Promise<RevokedDeviceMarker | null> {
  const value = await readJson(store, STORAGE_KEYS.revokedMarker);
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.revokedAt !== "string") return null;
  return {
    deviceName: typeof record.deviceName === "string" ? record.deviceName : null,
    revokedAt: record.revokedAt,
  };
}

export async function writeRevokedMarker(store: KeyValueStore, marker: RevokedDeviceMarker): Promise<void> {
  await store.setItemAsync(STORAGE_KEYS.revokedMarker, JSON.stringify(marker));
}

export async function clearRevokedMarker(store: KeyValueStore): Promise<void> {
  await store.deleteItemAsync(STORAGE_KEYS.revokedMarker);
}
