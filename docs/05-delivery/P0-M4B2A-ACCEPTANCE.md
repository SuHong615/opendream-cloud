# P0-M4b2a 候选验收记录

- 实现分支：`p0/m4b2a-app-deployment`
- 实现 PR：https://github.com/SuHong615/opendream-cloud/pull/22（已合并）
- 实现 head：`032784b020a5e946bc71d08bd8dd73cac5dccbd6`
- 验收修订分支：`p0/m4b2a-acceptance-handoff`
- 实现基线：`origin/main@5eb9199`
- 验收修订创建基线：`origin/main@d0a1ac8`
- 验收修订 PR base：`origin/main@213e9f`
- 迁移：PostgreSQL `0020_p0_m4b2a_app_deployment.sql`，SQLite `0018_p0_m4b2a_app_deployment.sql`
- 编号原因：main 已到 PG 0018 / SQLite 0016，M4b1 占用 PG 0019 / SQLite 0017，因此本任务顺延到 PG 0020 / SQLite 0018。
- 结论：**M4b2a 范围内通过**。产品验收决定将 D3、E7、C4 转交 P1 Task/Run/Artifact，M4b2a 保留并通过现行 Deployment gate、状态机与 Release 不可变性；F5 以候选 diff 事实判 PASS，范围内无待决项。

## 39 项逐条结果

| ID | 结果 | 证据与说明 |
|---|---|---|
| A1 | 通过 | Application/Release/RuntimeProfile/Deployment/AppEntitlement 均进入 PG 0020、SQLite 0018、OpenAPI、impl-routes 快照、注册路由和权限清单；`CONTRACT-01/04` 通过。 |
| A2 | 通过 | 五类对象写入口只在 control-plane；未修改 `services/*`、`apps/console` 或 operator；K8s runner 是安全失败占位。 |
| A3 | 通过 | 五类对象均带 `org_id`；Application/Release/Deployment/AppEntitlement 均带 `team_id` 和 `(team_id,org_id)` 复合外键；Deployment 另有同租户 app/release/profile 约束。 |
| A4 | 通过 | `app.read/use/create/manage/publish/deploy`、`app.deployment.read/manage`、`app.entitlement.read/apply/approve/revoke` 进入六角色矩阵和 `/me.permissions`；按基线不新增 `runtime.*`。 |
| A5 | 通过 | 只用 400 `validation_failed`、401、403、404、409 `conflict`/`idempotency_conflict`、412 `precondition_failed`；审计文件无 422；跨租户按 org 查询后 404。 |
| A6 | 通过 | principal 只来自签名 session/服务端解析；新增 `M4B2A-HEADER ignores forged x-oc identity headers`，viewer cookie 上伪造 org/user/role 头后仍返回 viewer 且无 `app.manage`。 |
| B1 | 通过 | 创建 App 强制合法 `team_id`，校验 team 属于当前 org、principal 具备团队成员资格，并检查团队/org 应用配额。 |
| B2 | 通过 | private 仅 owner，team 依赖团队成员，org 对同 org 可见；viewer 还要求 released/live、published Release 和有效 grant。`M4B2A-VISIBILITY` 覆盖 builder/viewer/auditor。 |
| B3 | 通过 | `scope=work` 与 viewer 消费面只保留 `released/live`，且 `hasPublishedApplicationRelease` 排除无 published Release 的应用。 |
| B4 | 通过 | 同租户跨团队返回 403 并写 `authz.denied`；跨租户返回 404。`M4B2A-SCOPE` 与 PG RLS 用例覆盖。 |
| B5 | 通过 | 列表/详情查询显式带 `org_id`，RLS 再限租户，不回退示例或 mock。 |
| C1 | 通过 | draft 创建和 publish 均要求 `app.publish`，并校验 Application、team 和 principal 资格。 |
| C2 | 通过 | published Release 的 manifest/content_hash/status 原地更新被 SQLite/PG trigger 拒绝；重复 publish 只幂等返回既有记录。 |
| C3 | 通过 | `UNIQUE(org_id,kind,resource_id,version)` 保证版本唯一；同 `content_hash` 明确 409 `duplicate_release_content`；同 key+payload 重放原结果。 |
| C4 | 转交 P1 Task/Run/Artifact | M4b2a 已证明热修生成新 Release 且旧 Release 保留；旧 Run/Artifact 的可追溯性依赖 Task/Run/Artifact 的数据模型与历史查询，产品验收决定转交 P1。 |
| C5 | 通过 | deprecate 改状态不删历史；`M4B2A-RELEASE` 断言 deprecated Release 创建新 Deployment 返回 412 `release_not_published`。 |
| C6 | 通过 | publish 写 `app.release.published` outbox/audit，响应返回 `request_id`/`audit_id`；测试核对固定 request id 与 audit 行。 |
| D1 | 通过 | 申请要求 `app.entitlement.apply`；部分唯一索引限制同一 principal/app/team 仅一个 pending/approved 有效申请。 |
| D2 | 通过 | approve/reject 要求 `app.entitlement.approve`，revoke 要求 `app.entitlement.revoke`；自批 403 已测。 |
| D3 | 转交 P1 Task/Run/Artifact | M4b2a 的 Deployment gate 已同时检查 `app.deploy`、有效 AppEntitlement、团队/org 配额；Task 创建 gate 依赖 Task 模块，产品验收决定转交 P1。 |
| D4 | 通过 | revoke/expire 后新 Deployment 立即被拒；历史 Deployment 和事件仍可读。 |
| D5 | 通过 | 配额不足返回 409 `conflict`，details 含 resource、current/used/limit、team/org 值和 `release_method`，不是 500。 |
| D6 | 通过 | requested/approved/rejected/revoked/expired 均写 audit；过期由租户范围扫描更新并记录 system 审计。 |
| E1 | 通过 | RuntimeProfile 含 mode、resource、image、network template、storage、quota、security context；secret-like 字段 400，响应无 Secret 明文；平台 `org_id NULL` profile 只读。 |
| E2 | 通过 | Deployment 必须引用 published Release、active RuntimeProfile，mode 必须匹配；不能用自由运行参数覆盖安全基线。 |
| E3 | 通过 | 创建/重建用 `app.deploy`；列表、详情、事件用 `app.deployment.read`。 |
| E4 | 通过 | stop/rollback/delete 用 `app.deployment.manage`，实现状态机、二次确认、幂等和审计；非法迁移 409。 |
| E5 | 通过 | 创建强制 Idempotency-Key；同 key 同 payload 重放，不同 payload 409 `idempotency_conflict`。 |
| E6 | 通过 | `deployment_events` 存状态、原因、actor、metadata、request_id 和时间；事件分页返回 request/audit 关联。 |
| E7 | 转交 P1 Task/Run/Artifact | M4b2a 的 stop/rollback/delete、历史保留和 retention 已实现；Application 暂停阻止新 Task 的端到端链路依赖 Task 模块，产品验收决定转交 P1。 |
| E8 | 通过 | `DeploymentRunner` 定义 provision/reconcile/stop/delete/status；control-plane 为事实源。未配置与 K8s 占位均立即 failed，不自动 running。 |
| E9 | 通过 | Mock 必须显式 `DEPLOYMENT_RUNNER=mock`，生产启动和选择器均拒绝 mock，无降级路径。 |
| E10 | 通过 | 未建 Pod/PVC/NetworkPolicy 对象表或裸 Pod CRUD；K8s runner 明确未实现，dedicated runtime 留给 M4b2b。 |
| F1 | 通过 | GitHub CI 的真实 PostgreSQL 16 作业全绿，执行了 FORCE RLS、显式 org 查询、跨团队 403、跨租户 404 与 audit 断言；`P0-M4b2a application traffic is isolated by tenant and team under FORCE RLS` 在 `07d718b` 重跑中通过。 |
| F2 | 通过 | 非占位 `CONTRACT-01/04` 检查 OpenAPI 与实现一致；全部 M4b2a 方法/路径存在于注册路由、OpenAPI 和 impl-routes 快照。 |
| F3 | 通过 | 本机 control-plane typecheck、workspace typecheck、lint、test、test:all 均退出 0；M4b2a 文件 15/15 通过，292 个断言。 |
| F4 | 通过 | 实现 PR #22 最终 head `032784b020a5e946bc71d08bd8dd73cac5dccbd6` 的 CI conclusion=success：https://github.com/SuHong615/opendream-cloud/actions/runs/47972979647；真实 PostgreSQL、控制面 coverage、workspace typecheck/test、console build 与 operator build 均通过。 |
| F5 | 通过 | 实现候选 PR #22 相对 main 仅修改 control-plane、测试、迁移、契约与交付文档；`apps/console` diff 为 0，M5 路由/页面文件 diff 为 0，未打开任何 M5 写入口。完整命令与输出见“F5 冻结面事实核对”。 |
| F6 | 通过 | 本文件按 39 项完整记录；范围拆分后 M4b2a 无待决项，D3/E7/C4 作为明确子项转交 P1 Task/Run/Artifact。 |

## 范围拆分与转交子项

M4b2a 仍负责 Application、Release、RuntimeProfile、Deployment、AppEntitlement 的 control-plane 对象、API、权限、状态机与 gate。产品验收决定把以下三个跨模块子项转交 P1 Task/Run/Artifact，不把它们计为 M4b2a 不通过项，也不删除本记录中的原始验收语义：

| ID | 保留在 M4b2a 的部分 | 转交 P1 Task/Run/Artifact 的部分 |
|---|---|---|
| D3 | 创建 Deployment 时检查 `app.deploy`、active AppEntitlement、团队/org 配额；不足时返回结构化 403/409 | 创建 Task 时执行同等权限、权益与配额 gate |
| E7 | Deployment stop/rollback/delete、旧 Release 与 Deployment 事件/历史保留、retention 软删除 | Application 暂停阻止新 Task 创建，并覆盖 Task 端到端链路 |
| C4 | 热修创建新 Release，旧 Release 保留且不可变 | 旧 Run/Artifact 关联到旧 Release 并可追溯查询 |

### 依赖图

```mermaid
flowchart LR
  M4b2a["M4b2a Control-plane contracts"] --> P1["P1 Task/Run/Artifact D3 / E7 / C4"]
  M4b2a --> M4b2b["M4b2b Operator + dedicated Pod"]
  M4b2a --> M4c["M4c"]
  M4b2a --> M4d["M4d"]
  M4b2a --> M5["M5 AgentLoop（冻结）"]
  P1 --> M5
  M4b2b --> M4c
  M4b2b --> M4d
```

图中的 M4b2a 完成 control-plane 契约并提供安全失败边界；M4b2b 才能把 Deployment 真正落到 dedicated runtime；P1 Task/Run/Artifact 补齐 Task gate、暂停端到端与 Run/Artifact 历史追溯；M4c、M4d、M5 消费稳定契约，不在本候选内解冻或扩展写入口。


## API 与 DB 断言

- Application：`GET/POST /api/v1/apps`、`GET/PATCH /api/v1/apps/:id`。
- Release：draft 创建、两步 publish、列表、nested deprecate；published 内容不可变。
- RuntimeProfile：`GET/POST/PATCH /api/v1/runtime-profiles`，读/写权限分别为 `app.deployment.read`/`app.deployment.manage`。
- Deployment：创建、列表、详情、事件、stop、rollback、delete、access-ticket。
- AppEntitlement：列表、申请、approve、reject、revoke。
- `M4B2A-DEPLOY-GATES`：未发布 Release=412、inactive profile=412、entitlement 缺失=403、配额超限=409、跨团队=403+审计、跨租户=404。
- `M4B2A-DEPLOY-LIFECYCLE`：合法/非法迁移、stop/delete 幂等、删除确认、rollback 历史与旧 Release 保留。
- `M4B2A-ACCESS-TICKET`：短时票据绑定 deployment/org/user，覆盖过期和跨租户拒绝。
- 五张对象表均 `ENABLE/FORCE ROW LEVEL SECURITY`，policy 使用 `app.org_id`。
- `releases` 有 `(org_id,kind,resource_id,version)` 唯一约束、idempotency 唯一索引、append-only delete/update trigger、published immutability trigger。
- `deployments` 有 `(team_id,org_id)`、`(app_id,org_id)`、`(release_id,org_id)`、`(runtime_profile_id,org_id)` 约束及 `(org_id,status)` 索引。
- AppEntitlement 有状态 CHECK 与 pending/approved 部分唯一索引。
- `pg-app.test.ts` 的 `P0-M4b2a application traffic is isolated by tenant and team under FORCE RLS` 是 PG 显式断言入口。

## 稳定错误映射

| HTTP | code | 使用场景 |
|---|---|---|
| 400 | `validation_failed` | schema/query/Idempotency-Key 无效、RuntimeProfile secret-like 字段 |
| 401 | `unauthorized` | 无有效 session/API key |
| 403 | `forbidden` | 跨团队无资格、自批、entitlement 缺失、生产启用 mock |
| 404 | `not_found` | 跨租户或对象不存在，不泄露存在性 |
| 409 | `conflict` / `idempotency_conflict` | 非法迁移、内容/配额冲突、同 key 不同 payload |
| 412 | `precondition_failed` | Release 未 published/deprecated、RuntimeProfile inactive、retention 仍生效 |

不存在 422 映射。

## 本机验证

执行日期：2026-12-08。

```text
bun run --cwd apps/control-plane typecheck  PASS
bun run typecheck                          PASS
bun run lint                               PASS
bun run test                               156 pass, 3 skip, 0 fail, 856 expectations, 26 files
bun run test:all                           343 pass, 30 skip, 0 fail, 2399 expectations, 63 files
bun test apps/control-plane/test/m4b2a-app-deployment.test.ts
                                            15 pass, 0 fail, 292 expectations
```

本机未设置 `TEST_POSTGRES_URL`，所以 `test:all` 跳过 30 个 PG 用例。`.github/workflows/ci.yml` 启动 PostgreSQL 16 并设置该变量；实现 head `032784b` 的 CI run [47972979647](https://github.com/SuHong615/opendream-cloud/actions/runs/47972979647) 全绿，其中 `Control-plane PostgreSQL RLS / backfill / app-under-RLS` 与 `Control-plane coverage` 两个真实 PG 作业均通过。

## F5 冻结面事实核对

F5 判 **PASS**，依据是仓库 range diff，而不是 UI 手工点击或运行时声明。实现候选范围是 `5eb9199..032784b`，以下 range diff 直接以实现基线到 PR head 核对 `apps/console` 与 M5 写入口；验收修订分支本身只修改本文件。

```text
$ git diff --stat 5eb9199..032784b
 .../db/migrations/0018_p0_m4b2a_app_deployment.sql |  245 +++
 .../db/pg/0020_p0_m4b2a_app_deployment.sql         |  287 ++++
 apps/control-plane/src/app.ts                      |   28 +
 apps/control-plane/src/context.ts                  |    2 +
 apps/control-plane/src/deployment/runner.ts        |  129 ++
 apps/control-plane/src/env.ts                      |    5 +
 apps/control-plane/src/lib/constants.ts            |   11 +
 apps/control-plane/src/lib/crypto.ts               |    7 +-
 .../src/repositories/app-entitlements.ts           |  242 +++
 .../control-plane/src/repositories/applications.ts |  267 ++++
 apps/control-plane/src/repositories/deployments.ts |  386 +++++
 apps/control-plane/src/repositories/releases.ts    |  210 +++
 .../src/repositories/runtime-profiles.ts           |  204 +++
 apps/control-plane/src/routes/app-deployment.ts    | 1654 ++++++++++++++++++++
 apps/control-plane/src/routes/apps.ts              |    2 -
 apps/control-plane/src/services/audit.ts           |   62 +-
 apps/control-plane/src/services/outbox.ts          |   16 +
 apps/control-plane/src/services/tickets.ts         |   39 +
 apps/control-plane/test/app-proxy.test.ts          |   12 +-
 apps/control-plane/test/contract.test.ts           |  118 +-
 .../test/m4b2a-app-deployment.test.ts              | 1188 ++++++++++++++
 apps/control-plane/test/pg-app.test.ts             |  107 ++
 .../02-architecture/G-V5-impl-routes-baseline.json |  394 +++--
 docs/02-architecture/openapi.yaml                  |  805 ++++++++--
 docs/05-delivery/P0-M4B2A-ACCEPTANCE.md            |  113 ++
 packages/shared/src/permissions.ts                 |   41 +-
 26 files changed, 6268 insertions(+), 306 deletions(-)

$ git diff --stat 5eb9199..032784b -- apps/console
<无输出：changed files = 0, insertions = 0, deletions = 0>

$ git diff --stat 5eb9199..032784b -- apps/console apps/control-plane/src/routes/m5.ts apps/control-plane/test/m5.test.ts
<无输出：M5 路由/测试文件 changed files = 0>

$ git diff --name-only 5eb9199..032784b -- apps/console
<无输出：console changed files = 0>

$ git diff --name-only 5eb9199..032784b -- apps/console apps/control-plane/src/routes/m5.ts apps/control-plane/test/m5.test.ts
<无输出：console/M5 changed files = 0>
```

核对结论：实现候选的 26 个变更文件中 `apps/console` 文件数为 0，M5 路由/测试文件数为 0；验收修订 PR 仅修改本验收文档，代码文件数为 0。因此 F5 的“console 冻结、M5 写入口未打开”由仓库事实成立。

## 与冻结基线/任务偏差

- 按 39 项基线使用两步 Release：创建 draft，再 nested publish；没有单次“创建即发布”入口。
- RuntimeProfile 复用 `app.deployment.read/manage`，未新增 `runtime.*`。
- AppEntitlement 使用 `pending/approved/rejected/revoked/expired`，不是 M4a 的 `active` 命名。
- 无 422，稳定错误码映射见上表。
- 未修改 `services/workspace-operator`；不存在 dedicated Pod/PVC/NetworkPolicy 真实执行。

## M4b2b 前置与接口

1. 实现 `K8sDeploymentRunner` 的 provision/reconcile/stop/delete/status，替换 safe-fail 占位。
2. 提供 Deployment 状态回报入口（事件/outbox 或内部 callback），由 control-plane 校验状态机并作为唯一事实源落库。
3. 实现 dedicated Pod/PVC/NetworkPolicy/Service/Ingress 与安全上下文，落实 RuntimeProfile 的资源、网络、存储、配额和 admission 约束。
4. 执行授权必须基于 active entitlement，禁止 runner 自行创建 Deployment，禁止未授权 Pod 生命周期 API。
5. 补齐 reconciliation、幂等、retention、失败恢复和审计关联；真实 dedicated runtime 完成前保持 fail closed。
6. C4 已转交 P1 Task/Run/Artifact，由旧 Run/Artifact 到旧 Release 的关联与历史查询补齐。