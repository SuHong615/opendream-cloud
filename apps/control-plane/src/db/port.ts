// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, types as pgTypes, type PoolClient } from "pg";

/**
 * 异步数据库端口。
 *
 * P0-M1 起，生产只使用 PostgreSQL（`DATABASE_URL` 必需）；SQLite 适配器仅保留给
 * 本地/CI 的内存或临时文件测试。所有新 SQL 必须出现在 repository/迁移中，路由层
 * 不直接写 SQL。
 *
 * 多租户：PostgreSQL 使用 `opencode_app`（NOBYPASSRLS）。每个请求必须让连接带上
 * `app.org_id` / `app.user_id`。`withTenant()` 提供显式事务级上下文；Fastify 的
 * 请求作用域（见 app.ts）通过 AsyncLocalStorage 为单条查询自动 `SET LOCAL`。
 */
export interface TenantScope {
  orgId?: string;
  userId?: string;
  /** API-key 认证前的 bootstrap：只允许按公开前缀定位 api_keys 行。 */
  apiKeyPrefix?: string;
  /** 桌面设备 token bootstrap：只允许按 token hash 定位 desktop_devices 行。 */
  deviceTokenHash?: string;
  /** 桌面配对码 bootstrap：只允许按 code hash 定位 desktop_pairings 行。 */
  pairingCodeHash?: string;
  /** SCIM Bearer token bootstrap：只允许按 token hash 定位 scim_tokens 行。 */
  scimTokenHash?: string;
  /** 已绑定的事务连接（withTenant 内部使用）。 */
  client?: PoolClient;
}

const tenantStorage = new AsyncLocalStorage<TenantScope>();

export function currentTenantScope(): TenantScope | undefined {
  return tenantStorage.getStore();
}

/** 在请求开始时进入租户作用域（Fastify onRequest）。 */
export function enterTenantScope(scope: TenantScope): void {
  tenantStorage.enterWith({ ...scope });
}

/** API-key 认证成功后把 org/user 补进当前请求作用域。 */
export function updateTenantScope(patch: Partial<TenantScope>): void {
  const store = tenantStorage.getStore();
  if (store) Object.assign(store, patch);
}

export function runWithTenantScope<T>(scope: TenantScope, fn: () => Promise<T>): Promise<T> {
  return tenantStorage.run({ ...scope }, fn);
}

let pgTypesConfigured = false;
function configurePgTypes(): void {
  if (pgTypesConfigured) return;
  pgTypesConfigured = true;
  // int8/bigserial: postgres returns int8 as string by default; the control-plane uses
  // numbers for counts, seq and epoch-ms. Numeric stays string (money precision).
  pgTypes.setTypeParser(20, (value: string) => Number(value));
}

export interface DatabasePort {
  readonly dialect: "sqlite" | "postgres";
  all<T>(sql: string, params?: unknown[]): Promise<T[]>;
  get<T>(sql: string, params?: unknown[]): Promise<T | null>;
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  transaction<T>(fn: (tx: DatabasePort) => Promise<T>): Promise<T>;
  /**
   * 在指定租户上下文中执行：BEGIN → SET LOCAL app.org_id/app.user_id → fn → COMMIT/ROLLBACK，
   * 连接归还前 RESET ALL。SQLite 适配器退化为普通事务。
   */
  withTenant<T>(orgId: string, fn: (tx: DatabasePort) => Promise<T>, options?: { userId?: string }): Promise<T>;
  /** 请求作用域透传；SQLite 直接执行。 */
  runWithScope<T>(scope: TenantScope, fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function pgSql(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

export class SqlitePort implements DatabasePort {
  readonly dialect = "sqlite" as const;
  private readonly db: Database;
  /**
   * SQLite has one connection. Several concurrent requests can interleave async work inside a
   * transaction, so transaction entry is serialized; otherwise a second BEGIN fails with
   * "cannot start a transaction within a transaction". Production (PostgreSQL) uses a pool.
   */
  private tail: Promise<void> = Promise.resolve();
  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
  }
  async all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.db.query(sql).all(...(params as never[])) as T[];
  }
  async get<T>(sql: string, params: unknown[] = []): Promise<T | null> {
    return (this.db.query(sql).get(...(params as never[])) as T | undefined) ?? null;
  }
  async run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    const result = this.db.query(sql).run(...(params as never[]));
    return { changes: result.changes };
  }
  async transaction<T>(fn: (tx: DatabasePort) => Promise<T>): Promise<T> {
    const run = this.tail.then(async () => {
      this.db.exec("BEGIN");
      try {
        const result = await fn(this);
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  async withTenant<T>(_orgId: string, fn: (tx: DatabasePort) => Promise<T>): Promise<T> {
    return this.transaction(fn);
  }
  async runWithScope<T>(_scope: TenantScope, fn: () => Promise<T>): Promise<T> {
    return fn();
  }
  async close(): Promise<void> {
    this.db.close();
  }
}

export class PostgresPort implements DatabasePort {
  readonly dialect = "postgres" as const;
  private readonly pool: Pool | null;
  constructor(connectionString: string, private readonly client?: PoolClient) {
    if (client) {
      this.pool = null;
      return;
    }
    configurePgTypes();
    const max = Number(process.env.DATABASE_POOL_MAX ?? 10);
    this.pool = new Pool({ connectionString, max: Number.isFinite(max) && max > 0 ? max : 10 });
  }
  private get executor(): Pool | PoolClient {
    if (this.client) return this.client;
    const scoped = currentTenantScope()?.client;
    return scoped ?? this.pool!;
  }
  private async applyScope(client: PoolClient, scope: TenantScope): Promise<void> {
    await client.query(
      "SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true), set_config('app.api_key_prefix', $3, true), set_config('app.device_token_hash', $4, true), set_config('app.pairing_code_hash', $5, true), set_config('app.scim_token_hash', $6, true)",
      [
        scope.orgId ?? "",
        scope.userId ?? "",
        scope.apiKeyPrefix ?? "",
        scope.deviceTokenHash ?? "",
        scope.pairingCodeHash ?? "",
        scope.scimTokenHash ?? "",
      ],
    );
  }
  private async withConnection<T>(run: (executor: Pool | PoolClient) => Promise<T>): Promise<T> {
    if (this.client) return run(this.client);
    const scope = currentTenantScope();
    if (scope?.client) return run(scope.client);
    const hasScope = Boolean(
      scope &&
        (scope.orgId ||
          scope.userId ||
          scope.apiKeyPrefix ||
          scope.deviceTokenHash ||
          scope.pairingCodeHash ||
          scope.scimTokenHash),
    );
    if (!hasScope) return run(this.pool!);
    const client = await this.pool!.connect();
    try {
      await client.query("BEGIN");
      await this.applyScope(client, scope!);
      const result = await run(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      await client.query("RESET ALL").catch(() => undefined);
      client.release();
    }
  }
  async all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await this.withConnection((executor) => executor.query(pgSql(sql), params));
    return result.rows as T[];
  }
  async get<T>(sql: string, params: unknown[] = []): Promise<T | null> {
    const rows = await this.all<T>(sql, params);
    return rows[0] ?? null;
  }
  async run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    const result = await this.withConnection((executor) => executor.query(pgSql(sql), params));
    return { changes: result.rowCount ?? 0 };
  }
  async transaction<T>(fn: (tx: DatabasePort) => Promise<T>): Promise<T> {
    if (this.client) return fn(this);
    const scope = currentTenantScope();
    if (scope?.client) return fn(this);
    const client = await this.pool!.connect();
    try {
      await client.query("BEGIN");
      if (
        scope &&
        (scope.orgId ||
          scope.userId ||
          scope.apiKeyPrefix ||
          scope.deviceTokenHash ||
          scope.pairingCodeHash ||
          scope.scimTokenHash)
      ) {
        await this.applyScope(client, scope);
      }
      const tx = new PostgresPort("", client);
      const result = await tenantStorage.run({ ...scope, client }, () => fn(tx));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      await client.query("RESET ALL").catch(() => undefined);
      client.release();
    }
  }
  async withTenant<T>(orgId: string, fn: (tx: DatabasePort) => Promise<T>, options: { userId?: string } = {}): Promise<T> {
    const scope: TenantScope = { orgId, userId: options.userId };
    if (this.client) {
      await this.applyScope(this.client, scope);
      return tenantStorage.run({ ...scope, client: this.client }, () => fn(this));
    }
    const client = await this.pool!.connect();
    try {
      await client.query("BEGIN");
      await this.applyScope(client, scope);
      const tx = new PostgresPort("", client);
      const result = await tenantStorage.run({ ...scope, client }, () => fn(tx));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      await client.query("RESET ALL").catch(() => undefined);
      client.release();
    }
  }
  async runWithScope<T>(scope: TenantScope, fn: () => Promise<T>): Promise<T> {
    return tenantStorage.run({ ...scope }, fn);
  }
  async close(): Promise<void> {
    if (!this.client && this.pool) await this.pool.end();
  }
}

export function isPostgresUrl(url: string | undefined): boolean {
  return typeof url === "string" && (url.startsWith("postgres://") || url.startsWith("postgresql://"));
}

export async function createDatabasePort(config: { url: string }): Promise<DatabasePort> {
  if (isPostgresUrl(config.url)) {
    const port = new PostgresPort(config.url);
    await port.all("SELECT 1");
    return port;
  }
  return new SqlitePort(config.url.startsWith("file:") ? config.url.slice(5) : config.url);
}
