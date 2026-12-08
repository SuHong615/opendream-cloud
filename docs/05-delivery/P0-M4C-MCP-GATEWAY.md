# P0-M4c MCP 连接 / 工具 / 策略 / 工具网关（文档库试点）

- 实现分支：`p0-m4c-mcp-gateway`
- 实现基线：`origin/main@4bebdf4`
- 实现 PR：https://github.com/SuHong615/opendream-cloud/pull/28
- 首个全绿 CI：run `48149407008`（head `800326ab88472c1056dc216b48d5f399a665d382`），22 个作业步骤全通过，含真实 PostgreSQL 16 的 M4C-PG 五条用例
- 迁移：PostgreSQL `0022_p0_m4c_mcp_gateway.sql`，SQLite `0020_p0_m4c_mcp_gateway.sql`
- 结论：**M4c 范围内通过**。Connection/Tool/Policy/Invocation 事实在 control-plane；mcp-hub 只执行协议；默认拒绝、写工具审批语义、票据化调用、跨租户/跨团队隔离均已落地并有测试证据。审批 UI/流程仍按计划留到 P1。

## 1. 范围与不变量

| 不变量 | 实现 |
|---|---|
| Connection/Tool/Policy/Invocation 的唯一权威在 control-plane | 四张表 + `repositories/mcp-gateway.ts`；mcp-hub 不写业务事实 |
| 工具默认拒绝 | 无适用策略即 `403 mcp_tool_denied`（`reason=no_policy`） |
| 写工具逐次审批 | `access=write` 即使策略 `allow`，缺 `approvals(status=approved)` 仍 `403 approval_required` |
| `ask` 先留待办记录 | `202 approval_required` + `approvals(status=pending)` + `mcp_tool_invocations(status=approval_required)` |
| 凭证只存引用 | `auth_secret_ref` 仅接受引用形态；GET 只返回 `*_configured` 布尔值 |
| 网关票据 | 复用 EdDSA/Ed25519 `McpTicketSigner`，TTL 60s；claims 绑定 org/connection/tool/scope |
| 客户端头不穿透 | control-plane 重新构造调 hub 的头；`x-oc-*` 不转发，测试断言为 0 |
| 上游失败不降级 | 网络/hub 失败返回 `502 upstream_unavailable`，invocation 记为 `error` |
| 跨租户/跨团队 | 跨租户 404；同租户跨团队 403 + `authz.denied` |

## 2. 数据模型

| 表 | 关键列 | 约束 |
|---|---|---|
| `mcp_connections` | `id, org_id, team_id, name, transport, endpoint, auth_secret_ref, state, created_by, created_at, updated_at` | `UNIQUE(org_id,name)`、`UNIQUE(id,org_id)`、`(team_id,org_id)->teams` |
| `mcp_tools` | `id, org_id, connection_id, name, description, input_schema, access, risk, state` | `UNIQUE(connection_id,name)`、`UNIQUE(id,org_id)`、`(connection_id,org_id)->mcp_connections` |
| `mcp_tool_policies` | 扩展 v3 表：新增 `tool_id, scope, reason`；`effect` 扩展为 `allow|ask|deny` | 保留 v3 列与索引；新增 `UNIQUE(org_id,tool_id,scope,subject_id) WHERE tool_id IS NOT NULL` 与 `(tool_id,org_id)->mcp_tools` |
| `mcp_tool_invocations` | `id, org_id, tool_id, connection_id, principal, status, request_id, latency_ms, approval_id, created_at` | `(tool_id,org_id)`、`(connection_id,org_id)` 复合外键 |

所有表均 `org_id` + `ENABLE/FORCE ROW LEVEL SECURITY`，policy 使用 `current_setting('app.org_id')`。v3 `mcp_tool_policies` 保持兼容：旧行原样保留，SQLite 通过 0020 重建表以放宽 `effect` CHECK，PG 通过 0022 原地替换 CHECK。

## 3. API（`/api/v1`）

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/mcp/connections` | `mcp.connection.read` | 按 org/team 可见性过滤；不返回 endpoint/secret 引用 |
| POST | `/mcp/connections` | `mcp.connection.manage` | 审计 `mcp.connection.created`；拒绝明文 secret |
| PATCH | `/mcp/connections/{id}` | `mcp.connection.manage` | 审计 `mcp.connection.updated` |
| DELETE | `/mcp/connections/{id}` | `mcp.connection.manage` | 审计 `mcp.connection.deleted` |
| POST | `/mcp/connections/{id}/refresh` | `mcp.connection.manage` | 经 mcp-hub 拉取；幂等 upsert；失败 `502/424`，不伪造 |
| GET | `/mcp/tools` | `mcp.tool.read` | 按连接可见性脱敏 |
| GET | `/mcp/tools/{id}` | `mcp.tool.read` | 跨团队 403 + `authz.denied` |
| PUT | `/mcp/tools/{id}/policy` | `mcp.policy.manage` | 单条 `effect/scope/subject_id/reason` upsert；审计 |
| POST | `/mcp/tools/{id}/invoke` | 决策链 | `allow` 调用 hub；`ask` 202；`deny`/无策略 403；写工具 403 缺审批 |

判定链：**org policy → 工具策略（team/role）→ 角色 grant（`mcp.tool.use`）→ 团队归属**；优先级 `deny > ask > allow`，无适用策略即拒绝。

错误语义：

| HTTP | code | 场景 |
|---|---|---|
| 403 | `mcp_tool_denied` | 无策略、策略 deny、无 `mcp.tool.use`、跨团队 |
| 403 | `approval_required` | 写工具缺已批准审批记录 |
| 202 | `approval_required`（body.status） | 策略 `ask`，已留 pending |
| 424 | `precondition_failed` | endpoint 缺失 / hub 依赖不可用（语义 424） |
| 502 | `upstream_unavailable` | 网络失败或 hub 返回错误，绝不降级为允许 |

## 4. 权限矩阵（新增键）

| 角色 | 新增权限 |
|---|---|
| org_admin | `mcp.connection.read/manage`、`mcp.tool.read/use/approve`、`mcp.policy.manage` |
| team_admin | `mcp.connection.read`、`mcp.tool.read/use/approve` |
| builder | `mcp.connection.read`、`mcp.tool.read/use` |
| operator | 无 |
| viewer | `mcp.tool.read` |
| auditor | `mcp.connection.read`、`mcp.tool.read` |

迁移同时写入 `role_permissions`，与 `packages/shared/src/permissions.ts` 静态矩阵一致；`GET /api/v1/me` 的 `permissions` 已包含新键。

## 5. 文档库试点

示例见 `docs/05-delivery/m4c-doclib-pilot.example.json`：

1. `POST /api/v1/mcp/connections` 建 `doclib-pilot`（`transport=http`，endpoint 可配置，`auth_secret_ref=env:DOCLIB_MCP_TOKEN`）。
2. `POST /api/v1/mcp/connections/{id}/refresh` 经 mcp-hub `tools/list` 写入工具目录。
3. 只读工具 `search_docs`/`read_doc` 配 `scope=org, effect=allow`。
4. 写工具 `write_doc` 配 `scope=org, effect=ask`（或 `deny`）；即使改成 `allow` 也仍需显式 `approvals(status=approved)`。
5. P1 审批 UI 未实现；`approvals` 的 pending/approved 语义与 `mcp_tool_invocations` 记录已就绪。

本地/试点运行时 mcp-hub 需 `PROXY_MODE=http`（`synthetic` 会返回 424，避免伪造工具目录）；control-plane 需注入 `MCP_TICKET_PRIVATE_KEY` 与 `MCP_HUB_URL`，hub 需配置匹配的 `MCP_TICKET_PUBLIC_KEY`/`KID`。

## 6. 验证证据

本机（2026-12-08，未设置 `TEST_POSTGRES_URL`，PG 用例由 CI 执行）：

```text
bun run --cwd apps/control-plane typecheck   PASS
bun run typecheck                            PASS
bun run lint                                 PASS
bun run test                                 161 pass, 3 skip, 0 fail, 871 expectations, 27 files
bun run test:all                             383 pass, 42 skip, 0 fail, 2739 expectations, 69 files
bun test apps/control-plane/test            214 pass, 39 skip, 0 fail, 253 tests, 40 files
bun test apps/control-plane/test/m4c-mcp-gateway.test.ts   17 pass, 0 fail, 117 expectations
bun test services/mcp-hub/test               28 pass, 0 fail, 136 expectations, 4 files
```

M4c 专项覆盖：

- 默认拒绝：无策略 → 403 `mcp_tool_denied` + invocation `denied` + `mcp.tool.invoked` 审计。
- 优先级：org `deny` 覆盖 team `allow`；role-scoped allow 不匹配 role 时拒绝。
- 写工具：`allow` + 无批准记录 → 403 `approval_required` + pending approval；把 pending 改为 approved 后同一调用成功。
- `ask` → 202 + pending approval + invocation `approval_required`。
- refresh 幂等：两次刷新工具 ID 集合不变；上游 500 → 502 且 `mcp_tools` 不落任何行。
- 票据：hub 收到 `Authorization: Bearer`，claims `org/connection/tool/scope` 一致，TTL ≤60s；client `x-oc-*` 头未转发。
- 跨租户：connection PATCH/DELETE/refresh 与 tool invoke 全部 404。
- 跨团队：403 + `authz.denied`，invocation `denied`。
- PG（CI）：四表 FORCE RLS 双租户对抗、无租户上下文 0 行、跨租户 `(connection_id,org_id)`/`(tool_id,org_id)` 复合外键拒绝、`effect=ask` 被接受。

## 7. 已知限制 / 后续

- 审批 UI 与审批通过接口属于 P1；M4c 只落 `approvals(status=pending|approved)` 与 `mcp_tool_invocations` 记录。
- `stdio` 连接在 M4c 仅保留模型字段；hub 对 stdio 返回 424（凭证型 stdio 仍按 M5.2 安全审批）。
- `auth_secret_ref` 目前支持 `env:NAME` 由 mcp-hub 解析；KMS/Vault 解析留给后续凭证中心。
- `GET /api/v1/mcp/connections/{id}` 未提供（任务契约只要求列表与 PATCH/DELETE）；详情通过列表/工具视图获取。
