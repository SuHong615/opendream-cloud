// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import * as SecureStore from "expo-secure-store";
import type { KeyValueStore } from "./storage";

/** Keychain (iOS) / Keystore-backed (Android) implementation for non-cookie local state. */
export const secureKeyValueStore: KeyValueStore = {
  getItemAsync: (key) => SecureStore.getItemAsync(key),
  setItemAsync: (key, value) => SecureStore.setItemAsync(key, value),
  deleteItemAsync: (key) => SecureStore.deleteItemAsync(key),
};
