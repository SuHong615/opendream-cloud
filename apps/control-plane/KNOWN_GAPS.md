# control-plane KNOWN_GAPS / 契约例外

契约源：`docs/02-architecture/openapi.yaml`（冻结基线；2026-11-04 ADR-017 后 **1.1.0 / 97 paths**）。
本文件列出 MVP 的 **允许例外** 与 **未实现项**；动态 diff 由 `test/contract.test.ts` + 本表共同维护。

## 0. P0-M1 偏差与例外（PostgreSQL + RLS）

| # | 偏差/例外 | 原因/影响 | 后续 |
| --- | --- | --- | --- |
| M1-01 | UUID 统一用 `text`（非 PG `uuid` 类型） | 与应用 `crypto.randomUUID()` 字符串零转换；策略用 `NULLIF(current_setting(...), '')` 而非 `::uuid` | 若 M2 要 DB 级 UUID 校验，再做在线 `USING` 转换 |
| M1-02 | `users` 未启用 RLS | 全局身份表（DATA-MODEL §3.1 无租户键）；登录按 email 定位用户发生在 org 上下文之前 | **M2 已完成**（M2-02）：身份级 RLS + security definer 登录函数 |
| M1-03 | `outbox_events` 未启用 RLS | 内部事件总线；跨租户 publisher 必须扫描 pending；API 仍强制 `org_id = ?` | **M2 已完成**（M2-03）：tenant RLS + 平台 publisher 连接 |
| M1-04 | 布尔标志沿用 `integer 0/1` | 保持现有路由/序列化兼容（openapi 字段不变） | M2 统一 boolean + 视图 |
| M1-05 | 启动时不再写全局 `OPENCODE_CONFIG_OUT` | PG 下无跨租户启动上下文；改为模型中心变更时按 org 写 | M2：按租户预热 |
| M1-06 | `sessions` 表仅建模，未接 Cookie/吊销 | 当前会话仍是签名 Cookie + 内存吊销 Set | **M2 已完成**（M2-10）：DB 会话 + `logout?all=1` + 自动吊销 |
| M1-07 | 能力目录只有 repository CRUD，无 HTTP 端点 | openapi 1.1 未定义 capability 路径，M1 不新增契约面 | M2 由 arch 冻结 API 后再暴露 |
| M1-08 | metrics 的跨租户 gauge 在 `opencode_app` 下为 0 | 运维指标需要 platform 连接；请求面仍按 RLS | M2：`DATABASE_METRICS_URL` / 专用 exporter |
| M1-09 | `seedDev` 仅 SQLite 测试路径 | PG 环境由迁移里的系统 prompts/roles 与显式 API 配置提供；Mock provider seed 不再写入 PG | M2：PG seed job |

## 0.1 P0-M2 变更、偏差与例外（身份与授权）

| # | 偏差/例外 | 原因/影响 | 后续 |
| --- | --- | --- | --- |
| M2-01 | `OrgRole` 枚举增量扩为 6 角色（保留 M1 四值） | 产品 v0.2 §3 需要 `org_admin/team_admin/builder/operator/viewer/auditor`；旧库/旧会话仍可能读到 owner/admin/member，应用统一 canonicalRole 归一化 | 数据回填后可删除旧枚举值（需 ADR + openapi minor） |
| M2-02 | `users` 启用身份级 RLS（self + 同 org 成员），并提供 `app_find_user_by_email` / `app_ensure_user` / `app_resolve_org_by_domain` SECURITY DEFINER 函数 | 登录/邀请发生在 org 上下文之前；直接放开 users 会跨租户读 email | 若平台需要全局用户检索，另建 platform 运维接口 |
| M2-03 | `outbox_events` 启用 tenant RLS；publisher 使用 `DATABASE_PLATFORM_URL`（回退 `DATABASE_MIGRATION_URL`）BYPASSRLS 平台连接 | publisher 必须跨租户扫描 pending；应用连接不得跨租户 | 生产显式注入 `DATABASE_PLATFORM_URL`；无平台连接时退化为单租户 dev |
| M2-04 | OIDC 仍是 `authorization_code`（未加 PKCE/JWKS/end-session） | M2 只做域名映射/JIT/每租户 IdP 配置；G-01 的 PKCE/JWKS 仍开放 | M3/M5 补 PKCE + JWKS + 登出 |
| M2-05 | `org_idp_configs.client_secret_ref` 复用现有 secret-box（`v1.*`）存储，不接外部 KMS | 与 `services/model-providers` 的加密口径一致；列名保持冻结 | KMS/secret manager 接线 |
| M2-06 | SCIM 只实现 ServiceProviderConfig/Users/Groups 的 core 子集；无 bulk/sort/etag；group→role 以 team displayName 匹配 `group_role_map.idp_group` | 满足 P0 停用/组→团队/组→角色权威源；复杂过滤由 IdP 侧收敛 | 按 IdP 实测补 filter/etag |
| M2-07 | `auditor` has no workspace mutation permissions; workspace content stays hidden while tenant-wide metadata is readable. | P0-M2.5 enforces metadata-only workspace lists/details and denies content/events/access tickets. | P1: add a dedicated `workspace.metadata.read` permission if product requires a first-class scope. |
| M2-08 | M2 新端点（switch/teams/SCIM/domains/IdP/SCIM tokens）未写进 openapi 1.1；仅在 `REGISTERED_ROUTES` + 契约 allowlist + `*-impl-routes*.json` 登记 | 冻结期只做增量；OrgRole 枚举已做增量扩值 | arch 评审后升 openapi minor |
| M2-09 | 登录拒绝（未知域名 / 未验证邮箱）在无租户上下文写 `audit_logs(org_id NULL)` | 用 `platform_audit_insert` 窄策略（仅 `app.org_id` 为空时允许 org NULL INSERT）；租户内拒绝仍走 tenant policy | 后续可改独立 security-events stream |
| M2-10 | 角色降级/IdP 变更会吊销该租户内会话；M1 内存 `REVOKED` Set 已删除 | `sessions` 表是吊销权威；多副本即时生效 | 会话/限流 Redis 化仍属 G-05 |

## 1. 契约例外（allowlist，非缺陷）

| 路由 | 类型 | 说明 | 处理 |
| --- | --- | --- | --- |
| `POST /api/v1/auth/dev-login` | dev-only | 无 OIDC 的本机登录；`ALLOW_DEV_LOGIN=1` 且 `NODE_ENV!=production`；生产 403 | arch 可在 openapi 加 `dev`/`experimental` tag；**不得进 SDK 默认面** |
| `GET /healthz` | 运维 | liveness 探针（G4 计划 §5 明确） | 不计契约破坏；生产由 K8s probe 使用 |
| `GET /readyz` | 运维 | readiness（DB + migrations） | 同上 |
| `GET /model-provider-presets` | G4 model-center（P2） | 内置 11 个供应商预设 | 待 arch 补 openapi |
| `POST /model-providers/{id}/test` | P2 | 连通性测试（200 `{ok,...}`，失败不 5xx） | 待 arch 补 openapi |
| `POST /model-providers/{id}/sync` | P2 | 拉取模型列表 | 待 arch 补 openapi |
| `POST /model-providers/{id}/activate` | P2 | 设为组织默认 provider（唯一 active） | 待 arch 补 openapi |
| `GET /model-config/preview` | P2 | 生成 opencode 配置预览（apiKey 掩码） | 待 arch 补 openapi |
| `POST /mcp-servers/{id}/submit-review` | v3 MCP | 提交审批 | 待 ADR/openapi 1.1 |
| `POST /mcp-servers/{id}/deprecate` | v3 MCP | 弃用（禁新绑定） | 待 ADR/openapi 1.1 |
| `POST /mcp-servers/{id}/offline` | v3 MCP | 下线（吊销绑定/凭证） | 待 ADR/openapi 1.1 |
| `GET/POST /mcp-servers/{id}/versions` | v3 MCP | 不可变版本 | 待 ADR/openapi 1.1 |
| `POST /mcp-servers/{id}/rollback` | v3 MCP | 切 stable 版本 | 待 ADR/openapi 1.1 |
| `GET/PUT /mcp-servers/{id}/tool-policy` | v3 MCP | 工具级 allow/deny（destructive 默认 deny） | 待 ADR/openapi 1.1 |
| `GET /mcp-call-logs` | v3 MCP | MCP 调用审计查询 | 待 ADR/openapi 1.1 |

> `GET /api/v1/auth/csrf` 已由 **ADR-017** 纳入契约 1.1.0（`getCsrfToken`），不再 allowlist。
> `PATCH/DELETE /api/v1/model-providers/{providerId}` 已在 openapi 中，G4 已实现（不再列 G-10）。
> 契约测试 `CONTRACT-01` 对上表显式 allowlist；其余已实现公开路由必须 ⊆ openapi。

## 1.1 模型中心实现偏差（G4 model-center，已知）

| # | 偏差 | 原因/影响 | 后续 |
| --- | --- | --- | --- |
| M-01 | DB `kind` 对 deepseek/qwen/kimi/glm/ollama/vllm 归一化为 `custom`，原值存 `preset_id` | SQLite 无法在保留 FK 数据下修改 CHECK；API/配置用 `effectiveKind` 还原 | 迁 PG 时扩 CHECK（G5） |
| M-02 | 历史 `LiteLLM Gateway` provider 无 `api_key_cipher`，不写入 opencode 配置 | 保证不下发明文/空 Key；仅新 provider（含 seed 企业 Mock）参与 | G5 补凭证或下线 |
| M-03 | seed 默认企业 Mock provider 仅在"无任何加密凭证 provider"时创建（非严格"无 provider"） | 兼容已有 dev 库与旧 43 测试（保留 LiteLLM seed） | 生产 seed 改为环境显式配置 |
| M-04 | 供应商 `base_url` 未做 SSRF 私网阻断（仅 URL 校验） | owner/admin 可配置任意地址，`/test` 会发起 GET | G5 接 SECURITY §6.1 私网/元数据阻断 |
| M-05 | `OPENCODE_CONFIG_OUT` 在 Windows 默认 `.data/opencode.json`（Linux/容器默认 `/shared/opencode.json`） | 防止本机向盘根写 `/shared` | compose 已显式设 `/shared/opencode.json` |

## 2. 未实现（G5+，不阻塞 G4）

| # | 缺口 | 影响 | 计划 |
| --- | --- | --- | --- |
| G-01 | 真实 OIDC（code+PKCE、JWKS、登出、group→role） | M2 已完成域名映射/JIT/每租户 IdP/组→角色；PKCE、JWKS 校验、end-session 仍未实现 | M3/M5 补 PKCE + JWKS + 登出 |
| G-02 | 真实 LiteLLM `/key/*` + spend log | 虚拟 Key/用量为 mock（`litellm_keys` 落库、无对外调用） | G5：接 LiteLLM + 对账（ADR-013） |
| G-03 | K8s Provisioner 运行（`K8sProvisioner` 仅编译） | 工作区为 Mock 状态机 | G5/kind：接 Operator，`ws-<orgId>` |
| G-04 | ~~PostgreSQL + RLS~~（P0-M1 已完成：PG 原生迁移、FORCE RLS、复合外键、双租户矩阵） | 生产请求只走 PG；SQLite 仅测试 | 剩余：分区/多副本/平台运维连接 |
| G-05 | Redis（会话/幂等/限流） | M2 会话已落 `sessions` 表并支持吊销；Redis 仍只用于 outbox 锁，多副本会话/限流未 Redis 化 | G5 |
| G-06 | ed25519 access-ticket | 当前 HMAC-HS256；claims 同构 | G5 换签名器 + JWKS（根路径） |
| G-07 | Redis/SSE 实时事件 | 当前仅 `GET /workspaces/{id}/events` 历史，无 SSE | G5 |
| G-08 | API Key 轮换（`POST /api-keys/{keyId}`） | 已实现创建/列表/吊销 | G5 |
| G-09 | 工作区 `retry`/`snapshots`/`restore`/destroy precheck | openapi 有、MVP 未实现 | G5（依赖 K8s/快照） |
| G-10 | `model-policies` DELETE（provider PATCH/DELETE 已实现） | openapi 有、MVP 未实现 | G5 |
| G-11 | 审计哈希链/OSS 锚定 | `audit_logs` append-only（应用层无 UPDATE/DELETE），无防篡改链 | G5（`audit_chain_heads`） |
| G-12 | 用量采集（LiteLLM 回调/拉取/对账） | `usage_records` 可写可查，无真实 ingest | G5 |
| G-13 | ~~多 org / teams / viewer 完整权限~~（P0-M2 已完成：6 角色表驱动权限、org 切换、teams API、SCIM/JIT） | 旧 M1 角色值经 canonicalRole 归一化 | 自定义角色编辑 UI（P1） |
| G-14 | CSRF 双提交完整浏览器流 | API 已强制 `X-CSRF-Token`；控制台需接 `/auth/csrf` | G4 联调（web-console） |

## 2.1 P0-S0 安全基线遗留（P1）

| # | 缺口 | 原因/影响 | 后续 |
| --- | --- | --- | --- |
| S0-01 | 内部调用尚未票据化（P1 前置） | memory-service Bearer、MCP internal token 与 capability `INTERNAL_SERVICE_TOKEN` 只用于服务间认证，不能作为用户身份或租户来源；用户门面已只信任 `requireSession` 且忽略客户端 `x-oc-*` | P1 设计短期、可审计、按调用方和租户约束的内部调用票据，替换共享 token 后再接入内部调用 |

## 3. 环境降级

- 无 Docker / 无 K8s 集群：G4 以 Mock Provisioner + `tsc` 编译 K8s 实现作为证据；真实部署 G7。
- SQLite：`journal_mode=WAL`、`foreign_keys=ON`、`busy_timeout=5000`；**单副本**，禁止 HPA>1。
- 生产 secret：`SESSION_SECRET`/`APIKEY_PEPPER`/`TICKET_SECRET`/`MEMORY_API_KEY` 必须显式注入且不得使用代码默认值；`MODEL_SECRET_KEY` 必须显式注入且至少 32 字符（`NODE_ENV=production` 时 dev-login 禁用）。

## 4. P0-M3 capability catalogue deviations and follow-ups

- P0 capability assets stay in control-plane: capabilities + capability_versions + capability_grants live in PostgreSQL. skill-center / mcp-hub become the content owners only in P1. P1 satellites pull published versions through internal read-only endpoints instead of control-plane calling out to services.
- Internal pull surface: GET /internal/capabilities/changes?since=<event_seq>&org=<org_id> returns published versions and content hashes in event_seq order; GET /internal/capabilities/:id/versions/:version returns the stored content. Both require the internal service token and filter strictly by org, so replaying a cursor is idempotent.
- Grant subject scope: capability_grants.subject_type is limited to team | user. Org-wide visibility is expressed by capabilities.visibility = 'org' and never by a grant subject. Migration 0014 remaps legacy 'org' grants onto the tenant default team, audits and removes legacy 'role' grants, then narrows the CHECK constraint.
- Authorization semantics: view = visibility or explicit grant; use = explicit grant or org visibility plus role capability.read; run = explicit grant only. Cross-tenant and cross-team denials return 404 and write audit rows (capability.grant.denied / authz.denied) so callers cannot probe other scopes.
- Model policy resolution: tenant default -> team -> role -> user, ordered by priority with deny overriding allow. POST /api/v1/model-policies/:id/preview shares the same resolver as runtime so preview matches enforcement. model_providers may be bound at platform / org / team level; secrets still go through secret-box.
- Cost attribution: usage aggregation reads usage_records.team_id, falling back to the tenant default team when it is NULL and flagging the resulting group unattributed. GET /api/v1/billing/attribution scopes team_admin to their team and auditor to the org; viewer is refused 403.
- Role backfill: legacy owner/admin/member/viewer aliases normalize to org_admin/org_admin/builder/viewer. Backfills for memberships and usage_records.team_id are idempotent and safe to re-run; legacy values stay readable for one release.
- Risks: capability_versions RLS depends on FORCE RLS plus the dynamic drift gate, so any new table must be added to the postgres-schema test key list. Grant mutations rely on listAdminTeamIds membership checks, so team membership changes must be audited. Model provider team bindings are limited to the tables added in M3; P1 provider ownership is still open.
- M4 prerequisites: real usage ingest and reconciliation, capability publish -> satellite propagation observability, provider key rotation, and audit hash chaining (G-11) before enterprise sign-off.


## 5. P0-M4a workspace entitlement deviations and follow-ups

- New-org creator bootstrap: dev-login personal-org creation and `POST /api/v1/orgs` write the creator's active `workspace_entitlements` row against the default team in the same transaction as the org, owner membership, and team. The transaction also writes `workspace_entitlement.bootstrap`; any failure rolls back the entire new-org operation.
- Joining an existing org through invitation, JIT, or SCIM does not bootstrap an entitlement. Enterprise members continue to use builder application plus org_admin/team_admin approval. `org_admin` can apply, but the API rejects self-approval with 403 and records an `authz.denied` audit event.

- Approval source of truth is the `workspace_entitlements` row state plus `audit_logs`; the legacy `approvals` table is not enabled or written for this flow.
- `always_on` currently reuses the existing `org_quotas.workspaces` and `team_quotas.workspaces` headroom plus a positive `team_quotas.budget_usd` as the conservative quota/budget gate. There is no dedicated always-on allocation or price field yet; missing quotas or exhausted headroom return HTTP 409 with `ws_quota_exceeded`.
- Workspace creation and start require an active entitlement scoped to the workspace's team. After revocation, an existing workspace remains readable and can be stopped, but it cannot be started and no new personal workspace can be created. Viewer and auditor roles do not bypass this gate.
- Revoked entitlement rows are retained as approval/revocation history. Because the partial unique index only covers non-revoked rows, a later application creates a new row instead of overwriting history.
- M4b prerequisites: strict data-plane isolation and runtime enforcement tied to entitlement/team scope, a dedicated always-on quota and price source, and usage/budget reconciliation before billing-critical approval automation.

## 6. P1 FileSpace / CloudFile minimal core (M4d) deviations and follow-ups

- FileSpace/CloudFile 最小真实内核覆盖：FileSpace create/list/get/delete、CloudFile 元数据、真实对象存储上传（S3/MinIO，未配置即拒绝）、目录列表、下载、软删除 + `retention_days` 保留窗口建模。未覆盖项见下。
- **版本历史**（文件多版本/回滚）未实现：`cloud_files` 单路径单行 upsert，无版本表/历史保留。
- **病毒扫描**未实现：上传不做恶意内容扫描，仅限制体积与 content-type 白名单。
- **公开发布/分享**未实现：无外链/公开 URL/跨组织分享端点；文件仅租户内团队范围可见。
- **Pod 保留**未实现：FileSpace 未关联工作区/容器/Pod 保留策略；`retention_days` 仅建模空间级保留窗口。
- **后台 purge**未实现：`retention_days` 已落列，但清理过期软删除行的 cron/job 尚未接入；`deleted_at` 标记后元数据长期保留。
- **目录对象**未实现：`is_dir` 列存在但无显式目录创建端点；目录列表由 path 前缀推导。
- **字节存储适配器**：生产走 S3/MinIO（`S3_*` 环境变量，复用既有对象存储抽象）；未配置 S3 时上传/下载都稳定返回 `503 storage_unavailable` 且不写元数据（不返回假成功）。测试模式（`NODE_ENV=test`）才使用 per-AppContext 共享的 `InMemoryFileStorage`。
- **桶懒创建与错误分类（评审 Blocker 4）**：`S3FileStorage` 首次使用前 `HeadBucket`，桶不存在则 `CreateBucket`（容忍并发创建竞态）；`put` 任何存储/桶/端点失败一律抛 `StorageUnavailableError`（路由映射 `503 storage_unavailable`），绝不假成功；`get` 区分 `NoSuchKey` → `StorageObjectNotFoundError`（`404 not_found`）与其它存储不可达 → `503 storage_unavailable`，不会把存储故障误报为 404。单元测试见 `test/p1-filespace-storage.test.ts`。
- **默认 compose 栈（评审 Blocker 4）**：`minio` 已移出 `onprem` profile，进入默认 `docker compose up -d` 栈（镜像 `bitnamilegacy/minio:2025.7.23`，官方 `minio/minio` 在本环境不可拉取）；`opendream-files` 桶由 control-plane 首次上传时懒创建，不依赖镜像内 `MINIO_DEFAULT_BUCKETS`（Bitnami 早期版本有该变量的启动回归）。
- **短期预签名上传/下载未实现**：P1 上传与下载字节都经 control-plane 代理（JSON `{path, content, encoding}` 上传，`GET .../files/:fileId` 回传字节）；没有 S3/MinIO 预签名 URL（presigned PUT/GET），也没有直传数据面。大文件/分片/断点续传不在本内核范围。
- **软删除不回收对象字节**：`deleted_at` 只标记元数据；`storage_key` 指向的对象字节在软删除后仍保留在对象存储，`retention_days` 的后台 purge 既未删除元数据行也未删除对象字节，短期不回收存储占用。
- 团队不是安全边界：隔离由 org FORCE RLS + `(team_id, org_id)`/`(filespace_id, org_id)` 复合外键 + 应用层 `isTeamMember`/`isTeamAdmin` ACL 共同保证；同租户跨团队拒绝写 `authz.denied` 审计并返回 403。
- **列表团队过滤**：`GET /api/v1/filespaces` 按调用者可访问 team 过滤（`org_admin`/`auditor` 全量、`team_admin` 其管理团队、其余按团队成员），`team_id` 查询参数不会放大成员范围。
