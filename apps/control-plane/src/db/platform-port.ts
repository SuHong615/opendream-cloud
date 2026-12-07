// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import { isPostgresUrl, PostgresPort, type DatabasePort } from "./port";

/**
 * Shared BYPASSRLS connection for application jobs that must discover work across tenants.
 * Rows selected with this port are always re-read and mutated inside `withTenant()`.
 */
export function getPlatformDatabasePort(ctx: AppContext): DatabasePort {
  if (!ctx.postgres) return ctx.dbPort;
  if (ctx.platformDbPort) return ctx.platformDbPort;
  const url = ctx.env.DATABASE_PLATFORM_URL ?? ctx.env.DATABASE_MIGRATION_URL;
  if (!url || !isPostgresUrl(url)) {
    throw new Error("PostgreSQL background jobs require DATABASE_PLATFORM_URL or DATABASE_MIGRATION_URL");
  }
  ctx.platformDbPort = new PostgresPort(url);
  return ctx.platformDbPort;
}

/** Run tenant-scoped work on PostgreSQL; SQLite has no RLS and no tenant context to bind. */
export function withTenantDatabase<T>(
  ctx: AppContext,
  orgId: string,
  fn: (db: DatabasePort) => Promise<T>,
): Promise<T> {
  return ctx.postgres ? ctx.dbPort.withTenant(orgId, fn) : fn(ctx.dbPort);
}

export async function closePlatformDatabasePort(ctx: AppContext): Promise<void> {
  const port = ctx.platformDbPort;
  ctx.platformDbPort = undefined;
  if (port && port !== ctx.dbPort) await port.close().catch(() => undefined);
}
