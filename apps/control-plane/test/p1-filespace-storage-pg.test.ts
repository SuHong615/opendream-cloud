// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { buildApp } from "../src/app";
import { loadEnv } from "../src/env";
import { migratePostgres } from "../src/db/postgres-migrate";
import type { FastifyInstance } from "fastify";
import { devLogin, headers, type AuthSession } from "./helpers/app";

/**
 * P1 FileSpace object-storage fail-closed behaviour over real HTTP.
 *
 * A non-test app instance requires PostgreSQL (SQLite is test-only per buildApp), so the 503
 * storage_unavailable path is proven here with NODE_ENV=development and no S3_* configuration.
 * The route must refuse uploads AND downloads without writing any cloud_files metadata.
 */
const adminUrl = process.env.TEST_POSTGRES_URL;
const APP_PASSWORD = "opencode-app-test-password";

if (!adminUrl) {
  console.warn("[p1-filespace-storage-pg] TEST_POSTGRES_URL is not set; skipping fail-closed HTTP test.");
}

let app: FastifyInstance;
let dir: string;
let owner: AuthSession;
let spaceId = "";

async function admin<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: adminUrl! });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

describe.skipIf(!adminUrl)("P1 FileSpace storage fail-closed over HTTP (no S3)", () => {
  beforeAll(async () => {
    await migratePostgres(adminUrl!);
    await admin((client) => client.query(`ALTER ROLE opencode_app PASSWORD '${APP_PASSWORD}'`));
    const appClientUrl = new URL(adminUrl!);
    appClientUrl.username = "opencode_app";
    appClientUrl.password = APP_PASSWORD;
    dir = mkdtempSync(join(tmpdir(), "oc-p1-fs-storage-"));
    const env = loadEnv({
      ...process.env,
      NODE_ENV: "development",
      DATABASE_URL: appClientUrl.toString(),
      DATABASE_MIGRATION_URL: adminUrl!,
      ALLOW_DEV_LOGIN: "1",
      SEED_DEV: "0",
      MOCK_PROVISION_MS: "5",
      DESTROY_COOLDOWN_MS: "40",
      WORKSPACE_IDLE_TIMEOUT_MS: "900000",
      WORKSPACE_IDLE_SWEEP_MS: "3600000",
      SESSION_SECRET: "test-session-secret-0123456789",
      APIKEY_PEPPER: "test-apikey-pepper-0123456789",
      TICKET_SECRET: "test-ticket-secret-0123456789",
      OPENCODE_CONFIG_OUT: join(dir, "opencode.json"),
      // Explicitly absent: S3_ENDPOINT / S3_BUCKET / S3_ACCESS_KEY / S3_SECRET_KEY.
    });
    const built = await buildApp({ env, quiet: process.env.OC_TEST_DEBUG !== "1" });
    app = built.app;
    await app.ready();
    owner = await devLogin(app, `pg-fs-nos3-${crypto.randomUUID().slice(0, 8)}@example.com`);
  }, 120_000);

  afterAll(async () => {
    if (app) await app.close();
    if (adminUrl && owner) {
      // orgs cascade to filespaces/cloud_files/teams/team_members; users are global identity rows.
      await admin((client) => client.query("DELETE FROM orgs WHERE id = $1", [owner.orgId]));
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("upload fails 503 storage_unavailable and writes no metadata; download also fails", async () => {
    const teamId = await admin(async (client) => {
      const result = await client.query<{ id: string }>(
        "SELECT id FROM teams WHERE org_id = $1 AND is_default = TRUE LIMIT 1",
        [owner.orgId],
      );
      return result.rows[0]?.id;
    });
    expect(teamId).toBeDefined();

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/filespaces",
      headers: headers(owner),
      payload: { team_id: teamId!, name: "storage-fail-closed", retention_days: 30 },
    });
    expect(created.statusCode).toBe(201);
    spaceId = (created.json() as { id: string }).id;

    const uploaded = await app.inject({
      method: "POST",
      url: `/api/v1/filespaces/${spaceId}/files`,
      headers: headers(owner),
      payload: { path: "hello.txt", content: "hello", encoding: "utf8" },
    });
    expect(uploaded.statusCode).toBe(503);
    expect((uploaded.json() as { error: { code: string } }).error.code).toBe("storage_unavailable");

    const counts = await admin(async (client) => {
      const files = await client.query<{ c: number }>(
        "SELECT COUNT(*)::int AS c FROM cloud_files WHERE filespace_id = $1",
        [spaceId],
      );
      const uploads = await client.query<{ c: number }>(
        "SELECT COUNT(*)::int AS c FROM audit_logs WHERE action = 'cloudfile.upload' AND org_id = $1",
        [owner.orgId],
      );
      return { files: files.rows[0]!.c, uploads: uploads.rows[0]!.c };
    });
    expect(counts.files).toBe(0);
    expect(counts.uploads).toBe(0);

    // Seed a metadata row with a storage_key; the byte fetch must still fail closed.
    const fileId = crypto.randomUUID();
    const now = Date.now();
    await admin((client) =>
      client.query(
        `INSERT INTO cloud_files (id, org_id, filespace_id, path, name, is_dir, content_type, size, sha256, storage_key, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, 'hello.txt', 'hello.txt', FALSE, 'text/plain', 5, $4, $5, $6, $7, $7)`,
        [fileId, owner.orgId, spaceId, "a".repeat(64), `stored/${owner.orgId}/${spaceId}/hello.txt`, owner.userId, now],
      ),
    );

    const downloaded = await app.inject({
      method: "GET",
      url: `/api/v1/filespaces/${spaceId}/files/${fileId}`,
      headers: { cookie: owner.cookie },
    });
    expect(downloaded.statusCode).toBe(503);
    expect((downloaded.json() as { error: { code: string } }).error.code).toBe("storage_unavailable");
  });
});
