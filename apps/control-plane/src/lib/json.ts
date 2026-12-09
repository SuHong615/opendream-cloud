// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
/**
 * JSON object normalization shared by repositories and routes.
 *
 * PostgreSQL returns `jsonb` columns as parsed objects while SQLite keeps them as TEXT; API
 * responses must be identical across both adapters, so callers always funnel through here.
 */
export function jsonObject(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  if (typeof value === "string") {
    if (value.trim() === "") return {};
    try {
      const parsed = JSON.parse(value) as unknown;
      return jsonObject(parsed);
    } catch {
      return {};
    }
  }
  if (typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}
