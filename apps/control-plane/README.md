# control-plane（G4 MVP → P0-M1 PostgreSQL）

OpenDream Cloud 控制面：Bun + Fastify 5 + Zod + **PostgreSQL 16 + FORCE RLS**。
契约源：`docs/02-architecture/openapi.yaml`（v1.1.0，97 paths）；设计：`docs/02-architecture/services/BACKEND.md`。

> **P0-M1 起生产只支持 PostgreSQL。** SQLite 适配器仅保留给测试（`NODE_ENV=test`，内存/临时文件）；
> 非 test 模式缺少 `DATABASE_URL=postgres://...` 时 `buildApp` 直接报错，不会回退 SQLite。
> 已迁移的业务路由全部走 `ctx.dbPort`；`ctx.sqlite` 在生产模式下是"调用即抛错"的占位对象。

## 启动

```bash
# 在仓库根
bun install

# 1) 准备 PostgreSQL 16 与两个角色（迁移用平台角色，应用用无 BYPASSRLS 角色）
#    opencode_platform: LOGIN BYPASSRLS（仅迁移/回填）
#    opencode_app:      LOGIN NOBYPASSRLS（请求服务）

# 2) 迁移（使用平台角色；幂等，可重跑）
DATABASE_URL=postgresql://opencode_platform:...@localhost:5432/opendream \
  bun run --cwd apps/control-plane db:migrate:postgres

# 3) 回填默认 Team（幂等）
DATABASE_URL=postgresql://opencode_platform:...@localhost:5432/opendream \
  bun run --cwd apps/control-plane db:backfill:teams

# 4) 启动（应用角色）
cd apps/control-plane
DATABASE_URL=postgresql://opencode_app:...@localhost:5432/opendream bun run start
```

环境变量（也可用根 `.env.example`）：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` / `CONTROL_PLANE_PORT` | `4000` | HTTP 端口 |
| `DATABASE_URL` | 无 | **必需**，`postgres://` / `postgresql://`；非 test 模式强制 |
| `DATABASE_MIGRATION_URL` | 回退 `DATABASE_URL` | `opencode_platform`（BYPASSRLS）连接；生产建议独立凭证 |
| `DATABASE_POOL_MAX` | `10` | 连接池上限 |
| `DATABASE_PATH` | `.data/control-plane.sqlite` | **仅测试** SQLite 回退使用 |
| `SESSION_SECRET` | dev 值 | 会话 Cookie HMAC；生产必须显式注入 |
| `APIKEY_PEPPER` | dev 值 | `ock_` Key HMAC pepper；生产必须显式注入 |
| `TICKET_SECRET` | dev 值 | access-ticket HMAC（生产换 ed25519）；生产必须显式注入 |
| `MEMORY_API_KEY` | dev 值 | memory-service 门面出站 Bearer；生产必须显式注入，不能作为用户租户身份 |
| `ALLOW_DEV_LOGIN` | `0` | 生产必须 `0`；本地/测试显式 `1` |
| `DESTROY_COOLDOWN_MIN` | `5` | 冷却期分钟（5–1440） |
| `MOCK_PROVISION_MS` | `120` | Mock Provisioner 状态推进步长 |
| `MODEL_SECRET_KEY` | dev 回退 `SESSION_SECRET` | 供应商 API Key AES-256-GCM 加密密钥；生产必须显式注入且 ≥32 字符 |
| `MODEL_PROVIDER_TEST_TIMEOUT_MS` | `10000` | `/model-providers/:id/test` 拉取 `/models` 超时 |
| `OPENCODE_CONFIG_OUT` | Win `.data/opencode.json` / Linux `/shared/opencode.json` | 生成的 opencode 配置目标（compose 挂载到 workspace） |
| `MCP_HUB_URL` | `http://127.0.0.1:4104` | v3 MCP 数据面（registry/lifecycle 转发）；**4104 为唯一端口，历史端口值已作废，出现即测试失败** |
| `MCP_INTERNAL_TOKEN` | 无 | hub → control-plane `call-logs:batch` 共享 token |
| `SEED_DEV` | `1` | 仅 SQLite 测试模式：幂等 seed 企业 Mock provider + 旧 LiteLLM + dev 策略 |

> ⚠️ `NODE_ENV=production` 时，`SESSION_SECRET`、`APIKEY_PEPPER`、`TICKET_SECRET`、`MEMORY_API_KEY`、`MODEL_SECRET_KEY` 必须由外部 Secret/KMS 显式注入；启动护栏会拒绝四个内置默认值，并要求 `MODEL_SECRET_KEY` ≥32 字符。dev 默认值仅用于本机。`opencode_app` 绝不能有 `BYPASSRLS`。

## 多租户 / RLS

- 租户键是 `orgs.id`，全部租户表保留 `org_id`（不做 `tenant_id` 改名）。
- 迁移文件：`db/pg/0001..0011`（`0001-0009` 为原 SQLite 迁移的 PG 等价翻译，`0010` 新增 Team/能力目录/Session/Approval 与 `team_id`，`0011` 建角色与 RLS）。
- 每张租户业务表 `ENABLE` + `FORCE ROW LEVEL SECURITY`；策略统一为
  `org_id = NULLIF(current_setting('app.org_id', true), '')`。平台级共享行（`org_id IS NULL`）只读。
- 请求作用域：Fastify `onRequest` 把 session/API-key/设备 token 身份放进 AsyncLocalStorage；`PostgresPort` 对每条查询
  `BEGIN → set_config('app.org_id'/'app.user_id', LOCAL) → query → COMMIT → RESET ALL`。
  需要多语句原子性的服务用 `dbPort.withTenant(orgId, fn)`。
- Team 不是安全边界：隔离靠应用 ACL + 复合外键 `(team_id, org_id) → teams(id, org_id)`。
- 例外（见 `KNOWN_GAPS.md`）：`users` 全局身份表、`outbox_events` 内部事件总线暂不开 RLS。

## 验证

```bash
bun test                 # 无 PG 时：SQLite 用例全绿，PG 用例显式 skip 并打印原因
# 有 PG 时额外跑 RLS / 复合外键 / 回填幂等 / 迁移幂等 / 真实应用 under RLS：
TEST_POSTGRES_URL=postgresql://postgres:...@localhost:5432/postgres bun test
bun run typecheck        # tsc --noEmit
curl -s localhost:4000/healthz
curl -s localhost:4000/readyz
```

PG 用例覆盖：无 `app.org_id` 时 `opencode_app` SELECT 返回 0 行、设 A 后查不到 B、跨租户 team_id 被复合外键拒绝、
同一迁移执行两次不报错、回填脚本可重跑、以及以 `opencode_app` 角色启动完整 control-plane 的双租户矩阵。

## MVP 端点（与 openapi 对齐）

- 认证：`POST /api/v1/auth/dev-login`（dev-only）、`GET /api/v1/me`、`POST /api/v1/auth/logout`、`GET /api/v1/auth/csrf`（契约缺口，见 KNOWN_GAPS）
- API Key：`GET/POST /api/v1/api-keys`、`DELETE /api/v1/api-keys/{keyId}`
- 模型：`GET/POST /api/v1/model-providers`、`PATCH/DELETE /model-providers/{id}`、`GET /api/v1/models`、`GET /models/{modelId}`、`GET/POST /api/v1/model-policies`、`GET/PUT /model-policies/{policyId}`、`POST /model-policies/{policyId}/preview`
- **模型中心（企业/第三方）**：`GET /model-provider-presets`、`PATCH/DELETE /model-providers/{id}`、`POST /model-providers/{id}/test|sync|activate`、`GET /model-config/preview`；API Key AES-256-GCM 加密存储、仅回显 `api_key_masked`；配置原子写 `OPENCODE_CONFIG_OUT`（含 `disabled_providers:["opencode"]`）
- **MCP（v3）**：`GET/POST /mcp-servers`、`GET/PATCH/DELETE /mcp-servers/{id}`、`.../submit-review|review|publish|deprecate|offline|health-check|health|versions|rollback`、`GET/PUT .../tool-policy`、`/mcp-bindings*`、`GET /mcp-call-logs`；registry 转发 mcp-hub，tool policy/调用审计在控制面（`POST /internal/mcp/call-logs:batch`）
- 工作区：`POST /workspaces/me/ensure`、`GET /workspaces`、`GET /workspaces/{id}`、`PATCH`、`start|stop|destroy|destroy/cancel`、`access-ticket`、`events`
- 审计/用量/健康：`GET /audit-logs`、`GET /usage`、`GET /api/v1/health`、`/healthz`、`/readyz`

## 行为要点

- 会话 Cookie：`__Host-oc_session`（HMAC、HttpOnly/Secure/Lax）；CSRF：`oc_csrf` + `X-CSRF-Token`；API Key：`Authorization: Bearer ock_...`。
- 9 态工作区状态机；非法迁移 409；Mock 收敛 `provisioning→starting→ready`；**退出不销毁**。
- 显式销毁：`POST /destroy` 二次确认（`confirm_name` + `acknowledge_data_loss`）→ 5min 冷却可取消 → Mock 到 `deleted`。
- access-ticket：HMAC JWT 60s、`aud=workspace:<id>`、jti 一次性；测试可导入 `verifyAndConsumeWorkspaceTicket` 验证。
- 模型策略：deny 优先、subject 精确度（org<role<user）、`priority` 小者优先；member 列表过滤，admin 可管理。
- 审计：登录/Key/工作区/策略写审计；`detail` 不含明文 Key。
- 错误：统一 `{error:{code,reason?,message,request_id}}`；`code` 16 枚举、`reason` 23 枚举。

## 已知缺口

见 [KNOWN_GAPS.md](KNOWN_GAPS.md)。P0-M1 已落地 PostgreSQL + FORCE RLS + Team/能力目录建模；真实 OIDC/LiteLLM/K8s/Redis 仍在后续里程碑。
