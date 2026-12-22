// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { resolveApiBaseUrl, type ApiBaseConfig } from "./api/client";

/** Compile-time public configuration. Only non-secret deployment addresses belong here. */
export function loadRuntimeConfig(): ApiBaseConfig {
  return resolveApiBaseUrl(process.env.EXPO_PUBLIC_API_BASE_URL);
}
