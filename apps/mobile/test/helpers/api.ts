// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import type { MobileApi } from "../../src/api/endpoints";
import { ApiError } from "../../src/api/errors";
import type { KeyValueStore } from "../../src/auth/storage";

function unexpected(name: string): () => never {
  return () => {
    throw new Error(`unexpected API call: ${name}`);
  };
}

/** Builds a MobileApi where every unconfigured endpoint fails loudly, so gating tests cannot pass by accident. */
export function makeApi(overrides: Partial<MobileApi> = {}): MobileApi {
  const base: Record<keyof MobileApi, unknown> = {
    getAuthConfig: unexpected("getAuthConfig"),
    devLogin: unexpected("devLogin"),
    getMe: unexpected("getMe"),
    refresh: unexpected("refresh"),
    logout: unexpected("logout"),
    listNotifications: unexpected("listNotifications"),
    markNotificationRead: unexpected("markNotificationRead"),
    markAllNotificationsRead: unexpected("markAllNotificationsRead"),
    listTasks: unexpected("listTasks"),
    getTask: unexpected("getTask"),
    listApprovals: unexpected("listApprovals"),
    decideApproval: unexpected("decideApproval"),
    listApps: unexpected("listApps"),
    listDeployments: unexpected("listDeployments"),
    listDevices: unexpected("listDevices"),
    registerDevice: unexpected("registerDevice"),
    revokeDevice: unexpected("revokeDevice"),
  };
  return { ...base, ...overrides } as unknown as MobileApi;
}

export class MemoryStore implements KeyValueStore {
  readonly values = new Map<string, string>();
  failWrites = false;

  async getItemAsync(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async setItemAsync(key: string, value: string): Promise<void> {
    if (this.failWrites) throw new Error("secure store unavailable");
    this.values.set(key, value);
  }

  async deleteItemAsync(key: string): Promise<void> {
    if (this.failWrites) throw new Error("secure store unavailable");
    this.values.delete(key);
  }
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function apiError(
  status: number,
  code: string,
  message: string,
  input: { reason?: string; details?: Record<string, unknown>; requestId?: string } = {},
): ApiError {
  return new ApiError({ status, code, message, ...input });
}