// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { describe, expect, test } from "bun:test";
import {
  P0_SHELL_PATHS,
  isP0Mode,
  isP0PathAllowed,
  isP0PublicPath,
  mockFallbackAllowed,
  shouldFreezeP0Path,
} from "../lib/p0";

describe("P0 console freeze", () => {
  test("production always enables P0 mode", () => {
    expect(isP0Mode({ NODE_ENV: "production" })).toBe(true);
    expect(isP0Mode({ NODE_ENV: "development" })).toBe(false);
    expect(isP0Mode({ NODE_ENV: "development", NEXT_PUBLIC_P0_MODULES: "1" })).toBe(true);
  });

  test("production never allows mock fallback", () => {
    expect(mockFallbackAllowed({ NODE_ENV: "production" })).toBe(false);
    expect(mockFallbackAllowed({ NODE_ENV: "development" })).toBe(true);
    expect(mockFallbackAllowed({ NODE_ENV: "test" })).toBe(true);
  });

  test("six legacy modules and exact v3.1 shell routes are allowed", () => {
    for (const path of [
      "/workspaces",
      "/workspaces/ws-1",
      "/org",
      "/org/teams",
      "/org/identity",
      "/models",
      "/skills",
      "/audit",
      "/usage",
      "/onboarding",
      ...P0_SHELL_PATHS,
    ]) {
      expect(isP0PathAllowed(path)).toBe(true);
    }
    for (const path of [
      "/apps/legacy",
      "/employees/1",
      "/legions/1",
      "/mcp/server-1",
      "/files/folder-1",
      "/deployments/dep-1",
      "/workflows",
      "/digital-human",
      "/squads",
      "/command-center",
      "/studio",
      "/admin",
    ]) {
      expect(isP0PathAllowed(path)).toBe(false);
    }
  });

  test("login, root, API and assets stay public", () => {
    for (const path of ["/", "/portal", "/login", "/login/reset", "/p0-frozen", "/api/v1/me", "/_next/static/chunk.js", "/logo.svg", "/icon.svg"]) {
      expect(isP0PublicPath(path)).toBe(true);
    }
    expect(isP0PublicPath("/apps")).toBe(false);
    expect(isP0PublicPath("/workspaces")).toBe(false);
  });

  test("middleware opens only the exact v3.1 shells and keeps legacy v1 routes frozen", () => {
    for (const path of P0_SHELL_PATHS) {
      expect(shouldFreezeP0Path(path, { NODE_ENV: "production" })).toBe(false);
    }
    expect(shouldFreezeP0Path("/apps/legacy", { NODE_ENV: "production" })).toBe(true);
    expect(shouldFreezeP0Path("/legions/1", { NODE_ENV: "production" })).toBe(true);
    expect(shouldFreezeP0Path("/workflows/run-1", { NODE_ENV: "production" })).toBe(true);
    expect(shouldFreezeP0Path("/workspaces/ws-1", { NODE_ENV: "production" })).toBe(false);
    expect(shouldFreezeP0Path("/login", { NODE_ENV: "production" })).toBe(false);
    expect(shouldFreezeP0Path("/apps", { NODE_ENV: "development" })).toBe(false);
    expect(shouldFreezeP0Path("/apps", { NODE_ENV: "development", NEXT_PUBLIC_P0_MODULES: "1" })).toBe(false);
    expect(shouldFreezeP0Path("/legions/1", { NODE_ENV: "development", NEXT_PUBLIC_P0_MODULES: "1" })).toBe(true);
  });
});
