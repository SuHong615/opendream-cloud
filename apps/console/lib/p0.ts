// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
export type P0Environment = {
  NODE_ENV?: string;
  NEXT_PUBLIC_P0_MODULES?: string;
};

// Next.js inlines these direct property reads in client bundles. Passing
// `process.env` as a whole object into a helper would be empty in the browser.
const BUILD_NODE_ENV = process.env.NODE_ENV;
const BUILD_P0_FLAG = process.env.NEXT_PUBLIC_P0_MODULES;

/** Production always freezes the console to the six P0 modules; local can opt in. */
export function isP0Mode(env?: P0Environment): boolean {
  const nodeEnv = env ? env.NODE_ENV : BUILD_NODE_ENV;
  const flag = env ? env.NEXT_PUBLIC_P0_MODULES : BUILD_P0_FLAG;
  return nodeEnv === "production" || flag === "1";
}

/**
 * Mock/demo data is a development-only convenience. Production must never fall
 * back to sample identities, workspaces or usage; API failures render errors
 * or empty states instead.
 */
export function mockFallbackAllowed(env?: Pick<P0Environment, "NODE_ENV">): boolean {
  const nodeEnv = env ? env.NODE_ENV : BUILD_NODE_ENV;
  return nodeEnv !== "production";
}

export const P0_MODULE_PATHS = [
  "/work",
  "/studio",
  "/admin",
  "/library",
  "/workspaces",
  "/org",
  "/org/teams",
  "/org/identity",
  "/models",
  "/skills",
  "/audit",
  "/usage",
  "/onboarding",
] as const;

/**
 * IA v3.1 P0 read-only shells. These exact routes are reachable, but their
 * legacy descendants remain frozen so old v1 write pages cannot mount.
 */
export const P0_SHELL_PATHS = [
  "/apps",
  "/employees",
  "/legions",
  "/mcp",
  "/files",
  "/deployments",
] as const;

const P0_PUBLIC_PATHS = ["/", "/portal", "/login", "/p0-frozen"] as const;

function normalizePath(pathname: string): string {
  return pathname.split("?")[0]?.split("#")[0] || "/";
}

/** Paths that must remain reachable when the six-module P0 navigation is frozen. */
export function isP0PublicPath(pathname: string): boolean {
  const path = normalizePath(pathname);
  if (path === "/api" || path.startsWith("/api/")) return true;
  if (path === "/_next" || path.startsWith("/_next/")) return true;
  if (path === "/favicon.ico" || /\.[a-z0-9]+$/i.test(path)) return true;
  return P0_PUBLIC_PATHS.some(
    (allowed) => path === allowed || (allowed !== "/" && path.startsWith(`${allowed}/`)),
  );
}

export function isP0PathAllowed(pathname: string): boolean {
  const path = normalizePath(pathname);
  if ((P0_SHELL_PATHS as readonly string[]).includes(path)) return true;
  return P0_MODULE_PATHS.some(
    (allowed) => path === allowed || path.startsWith(`${allowed}/`),
  );
}

/** Route-level freeze used by middleware before legacy pages can mount or fetch data. */
export function shouldFreezeP0Path(pathname: string, env?: P0Environment): boolean {
  return isP0Mode(env) && !isP0PublicPath(pathname) && !isP0PathAllowed(pathname);
}