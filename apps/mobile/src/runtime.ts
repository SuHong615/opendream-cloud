// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { Linking } from "react-native";
import { createApiClient } from "./api/client";
import { createMobileApi, type MobileApi } from "./api/endpoints";
import { expoFetchAdapter } from "./api/nativeFetch";
import {
  clearCsrfToken as clearStoredCsrfToken,
  readCsrfToken,
  writeCsrfToken,
  type KeyValueStore,
} from "./auth/storage";
import { secureKeyValueStore } from "./auth/secureStore";
import { getDefaultDeviceName } from "./device/nativeDeviceInfo";

/** Platform adapters injected into the pure UI layer. */
export interface MobileRuntime {
  api: MobileApi;
  store: KeyValueStore;
  defaultDeviceName: string;
  openUrl: (url: string) => Promise<unknown>;
  restoreCsrfToken: () => Promise<void>;
  clearCsrfToken: () => Promise<void>;
}

/**
 * Wires the native cookie jar (through Expo fetch), SecureStore for CSRF/device metadata, and
 * system-browser linking. Session cookies are HttpOnly and remain owned by the platform cookie jar.
 */
export function createMobileRuntime(baseUrl: string, onUnauthorized?: () => void): MobileRuntime {
  let csrfToken: string | null = null;
  const store = secureKeyValueStore;

  const acceptCsrfToken = (token: string) => {
    csrfToken = token;
    void writeTokenSafely(store, token);
  };

  const client = createApiClient({
    baseUrl,
    fetchImpl: expoFetchAdapter,
    getCsrfToken: () => csrfToken,
    setCsrfToken: acceptCsrfToken,
    onUnauthorized,
  });
  const api = createMobileApi(client, { onCsrfToken: acceptCsrfToken });

  return {
    api,
    store,
    defaultDeviceName: getDefaultDeviceName(),
    openUrl: (url) => Linking.openURL(url),
    restoreCsrfToken: async () => {
      csrfToken = await readCsrfToken(store);
    },
    clearCsrfToken: async () => {
      csrfToken = null;
      await clearStoredCsrfToken(store);
    },
  };
}

async function writeTokenSafely(store: KeyValueStore, token: string): Promise<void> {
  try {
    await writeCsrfToken(store, token);
  } catch {
    // Keep the in-memory token for the current process; the next launch can re-authenticate.
  }
}
