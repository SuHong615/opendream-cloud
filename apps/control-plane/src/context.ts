// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { DatabaseHandle } from "./db/client";
import type { DatabasePort } from "./db/port";
import type { Env } from "./env";
import type { Provisioner } from "./provisioner/types";
import type { DeploymentRunner } from "./deployment/runner";

export interface AppContext {
  env: Env;
  /**
   * 仅 SQLite 测试适配器存在。P0-M1 起生产（PostgreSQL）不再创建 SQLite；
   * 该字段为 legacy 兼容，生产模式下是一个调用即抛错的占位对象。
   */
  database: DatabaseHandle;
  sqlite: DatabaseHandle["sqlite"];
  db: DatabaseHandle["db"];
  /** 异步数据库端口：生产为 PostgreSQL，测试为 SQLite。新代码只允许使用它。 */
  dbPort: DatabasePort;
  /** true = 生产 PostgreSQL 模式；false = 测试 SQLite 模式。 */
  postgres: boolean;
  /** Lazily opened BYPASSRLS port for cross-tenant background discovery. */
  platformDbPort?: DatabasePort;
  provisioner: Provisioner;
  deploymentRunner: DeploymentRunner;
  version: string;
}
