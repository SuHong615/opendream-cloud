// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

/** PG-native migrations (P0-M1). SQLite migrations live in ../../db/migrations and are test-only. */
const migrationsDir = fileURLToPath(new URL("../../db/pg", import.meta.url));

/**
 * Legacy helper kept for the SQLite→PG translation regression test.
 * New PG DDL is written natively in db/pg and is not passed through this converter.
 */
export function toPostgresSql(sql: string): string {
  return sql
    .replace(/^\s*PRAGMA[^;]+;\s*$/gim, "")
    .replace(/\bifnull\s*\(/gi, "coalesce(")
    .replace(/INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi, "BIGSERIAL PRIMARY KEY")
    .replace(/\bINTEGER\b/gi, "BIGINT");
}

export interface MigrateOptions {
  dir?: string;
  /** Only verify DDL idempotency: execute every file once more without touching schema_migrations. */
  applyRawTwice?: boolean;
}

export async function migratePostgres(connectionString: string, dirOrOptions: string | MigrateOptions = migrationsDir): Promise<string[]> {
  const options: MigrateOptions = typeof dirOrOptions === "string" ? { dir: dirOrOptions } : dirOrOptions;
  const dir = options.dir ?? migrationsDir;
  const client = new Client({ connectionString });
  await client.connect();
  try {
    // Advisory lock keeps concurrent control-plane replicas from racing the migration set.
    await client.query("SELECT pg_advisory_lock(727001)");
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at bigint NOT NULL)");
    if (options.applyRawTwice) {
      for (const file of readdirSync(dir).filter((name) => name.endsWith(".sql")).sort()) {
        await client.query(readFileSync(join(dir, file), "utf8"));
      }
      return [];
    }
    const applied = new Set((await client.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((row) => row.version));
    const files = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
    const ran: string[] = [];
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = readFileSync(join(dir, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)", [file, Date.now()]);
        await client.query("COMMIT");
        ran.push(file);
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${file} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return ran;
  } finally {
    await client.query("SELECT pg_advisory_unlock(727001)").catch(() => undefined);
    await client.end();
  }
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url?.startsWith("postgres")) {
    console.error("DATABASE_URL must be a postgres:// or postgresql:// URL");
    process.exit(1);
  }
  const ran = await migratePostgres(url);
  console.log(`[pg-migrate] ${ran.length ? ran.join(", ") : "already up to date"}`);
}
