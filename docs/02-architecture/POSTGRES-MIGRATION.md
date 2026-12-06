# SQLite → PostgreSQL 迁移方案（P1）

> **P0-M1 状态（已落地）**：control-plane 生产强制 PostgreSQL；PG 原生迁移在
> `apps/control-plane/db/pg/0001..0011`（`0001-0009` 为原 9 个 SQLite 迁移的等价翻译，
> `0010` 新增 Team/能力目录/Session/Approval + `team_id` + 复合外键，`0011` 建
> `opencode_app`/`opencode_platform` 角色与 FORCE RLS）。请求面走 `ctx.dbPort` +
> `withTenant`/请求级 `SET LOCAL`；SQLite 仅保留给测试。命令：
>
> ```bash
> DATABASE_URL=postgresql://opencode_platform:...@host/db bun run --cwd apps/control-plane db:migrate:postgres
> DATABASE_URL=postgresql://opencode_platform:...@host/db bun run --cwd apps/control-plane db:backfill:teams
> TEST_POSTGRES_URL=postgresql://postgres:...@host/postgres bun test   # apps/control-plane
> ```
>
> 无 `TEST_POSTGRES_URL` 时 PG 用例显式 skip 并打印原因，不会静默通过。CI 使用
> `postgres:16` service。剩余 M2 事项见 `apps/control-plane/KNOWN_GAPS.md §0`。
>
> ~~当前状态：本地 compose 使用 **SQLite**（`bun:sqlite` + Drizzle），适合单机 POC。~~
> P0-M1 已将本地 compose 与生产路径切到 **PostgreSQL**；SQLite 只用于测试适配器。
> 目标：企业私有化 HA 使用 **PostgreSQL**（CloudNativePG/Patroni），支持多副本控制面。

## 1. 为什么不能直接换连接串

业务代码大量使用同步 SQLite API：

```ts
ctx.sqlite.query<T, [string]>("SELECT ...").get(id)
ctx.sqlite.query("INSERT ...").run(...)
```

PostgreSQL 客户端是异步 API。直接替换会导致所有路由/服务需要改为 `async`，并调整事务边界。

## 2. 迁移步骤

> 已落地：`apps/control-plane/src/db/port.ts`（`DatabasePort`、`SqlitePort`、`PostgresPort`），并已将**凭证中心、设备配对/列表/bootstrap/模型代理、API Key、Prompt 库、Outbox/DLQ、审计日志、用量查询、工作区生命周期（workspace service）、MCP 工具策略/调用日志**路由迁移到 `ctx.dbPort` 作为渐进式示例。
>
> 数字军团/Agent Run 状态额外支持 `agent-workforce` 的 Postgres 双写与启动 overlay：设置 `DATABASE_URL` 后写入 `workforce_state(kind,id,data jsonb)`；本地 compose 的 `postgres` 服务监听 `:55432`。
> **Postgres schema 已可迁移**：`bun run --cwd apps/control-plane db:migrate:postgres`（需 `DATABASE_URL=postgresql://...`），自动转换 `PRAGMA/ifnull/INTEGER/AUTOINCREMENT` 并记录 `schema_migrations`；双适配器测试与 schema 测试均已通过。
> 双适配器测试：`TEST_POSTGRES_URL=postgresql://... bun test test/db-port.test.ts`；未设置时只跑 SQLite，保证 CI 无外部依赖。

| 阶段 | 工作 | 验收 |
| --- | --- | --- |
| P1-1 | 抽象 `DatabasePort` 接口（query/execute/transaction），SQLite 适配器保持同步，Postgres 适配器返回 Promise | 现有单测全绿 |
| P1-2 | 路由/服务改为 await；事务内禁止跨服务调用 | 双适配器单测 |
| P1-3 | 编写 Postgres schema（表/索引/约束/枚举），迁移种子数据 | `psql` 初始化成功 |
| P1-4 | 双写/影子读（可选）；灰度切流 | 数据一致性校验 |
| P1-5 | 生产切换 Postgres，SQLite 保留只读回滚窗口 | 故障回滚演练 |

## 3. 类型映射

| SQLite | PostgreSQL |
| --- | --- |
| `TEXT` | `text` |
| `INTEGER` 时间戳 | `bigint`（毫秒）或 `timestamptz` |
| `INTEGER` 布尔 | `boolean` |
| `TEXT` JSON | `jsonb` |
| `TEXT PRIMARY KEY` | `text PRIMARY KEY` / `uuid` |
| `AUTOINCREMENT` | `bigserial` / identity |
| `INSERT OR IGNORE` | `INSERT ... ON CONFLICT DO NOTHING` |
| `datetime('now')` | `now()` |
| `PRAGMA` | 删除（连接池/隔离级别配置替代） |

## 4. 关键表

- `orgs` / `users` / `memberships` / `sessions`
- `workspaces` / `workspace_snapshots`
- `model_providers` / `models` / `model_policies`
- `mcp_servers` / `mcp_versions` / `mcp_bindings`
- `audit_logs` / `usage_records` / `api_keys`
- `credentials` / `desktop_devices` / `desktop_pairings`
- `prompts` / `skills` / `agent_*`（agent-workforce 目前内存，需一并落库）

## 5. 连接与 HA

```bash
DATABASE_URL=postgresql://opendream:***@postgresql-ha-pgpool.opendream-data.svc:5432/opendream
DATABASE_POOL_MAX=20
DATABASE_SSL=require
```

- 使用 PgBouncer（transaction 模式）或 CloudNativePG 内置 pooler；
- 迁移使用单实例 Job，`schema_migrations` 行级锁/ advisory lock；
- 备份：pgBackRest / CloudNativePG 定时备份 + WAL 归档；
- 恢复演练：季度，目标 RPO ≤ 15min、RTO ≤ 1h。

## 6. 当前不做（P0-M1 之后）

- M2：分区大表（audit/usage/workspace_events）、多副本平台运维连接、`users` 身份级 RLS。
- M2：能力目录/Team 的 HTTP API 与卫星中心挂接（M1 只建表 + repository CRUD）。
- 不承诺当前 compose 可无限制多副本（连接池/迁移锁已就绪，但 operational metrics 仍单点）。
- 双写/影子读：无生产数据，按 v1.1 决策直接硬切，不做双写。
