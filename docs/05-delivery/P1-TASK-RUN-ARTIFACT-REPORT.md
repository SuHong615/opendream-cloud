# P1 Task / Run / Artifact 工作主链交付报告

- 分支：`p1-task-run-artifact`
- 基线：`main@d0a1ac8`（P0-M4b2a 合入后）
- 迁移：PostgreSQL `0021_p1_task_run_artifact.sql`，SQLite `0019_p1_task_run_artifact.sql`
- 编号分配：协调者确认 main 当前 PG 最大 0020、SQLite 最大 0018；M4b2b 顺延 PG 0022 / SQLite 0020。
- 范围：补齐 M4b2a 转交的 D3、E7、C4；未修改冻结的 M4b2a API，未修改 `apps/console` 或 `services/*`。

## 交付内容

### 数据库与租户边界

- `tasks`、`task_runs`、`task_artifacts`、`task_events` 均带 `org_id`，并在 PostgreSQL 中启用 `ENABLE ROW LEVEL SECURITY` 与 `FORCE ROW LEVEL SECURITY`。
- `tasks` 通过 `(team_id, org_id)`、`(app_id, org_id)`、`(deployment_id, org_id)`、`(release_id, org_id)` 复合外键阻止同库跨租户引用。
- `task_runs` 通过 `(task_id, release_id, org_id)` 外键强制 Run 继承 Task 固定 Release；Artifact 通过 `(run_id, task_id, org_id)` 保持 Run/Task 血缘。
- Task 的 `team_id`、`app_id`、`deployment_id`、`release_id`、`created_by` 在 SQLite/PG 均由触发器禁止更新，防止绕过 API 改写绑定。
- `task_events` 为 append-only：SQLite 禁止 UPDATE/DELETE；PG 对应用角色 `opencode_app` 禁止 UPDATE/DELETE。
- 索引覆盖 `(org_id, state, created_at)`、team/app/deployment 历史查询和 Run/Artifact 血缘查询。
- PG 额外为 Run/Artifact 幂等键建立唯一索引；Task 事件以 `(org_id, run_id, idempotency_key)` 保证回调重放幂等。

### API 与权限

- `POST /api/v1/tasks`、`GET /api/v1/tasks`、`GET /api/v1/tasks/:id`、`POST /api/v1/tasks/:id/cancel` 已注册到路由快照和 OpenAPI。
- 内部回调 `POST /internal/tasks/:id/runs`、`POST /internal/runs/:id/status`、`POST /internal/runs/:id/artifacts` 已登记 OpenAPI。
- 新增权限：`work.task.read`、`work.task.create`、`work.task.cancel`、`work.artifact.read`、`work.artifact.share`，同步到 `packages/shared/src/permissions.ts`、两套 role_permissions 迁移和 `/api/v1/me.permissions`。
- 角色矩阵：
  - `org_admin`、`team_admin`、`builder`：五项 `work.*` 权限。
  - `viewer`：Task read/create/cancel 与 Artifact read。
  - `auditor`：Task/Artifact 只读。
  - `operator`：不授予 `work.*`，避免默认读取工作内容。
- 跨租户读取按 `org_id` 查询后返回 404；同租户跨团队返回 403，并写 `authz.denied` 审计。

### Task 创建 gate（D3）

创建顺序为：

1. `app.use` 权限，再校验 `work.task.create` 权限。权限检查在资源查找之前执行，避免未授权调用者探测 App/Deployment 是否存在。
2. 解析 App/Deployment；校验 `team_id` 所属团队与成员关系。
3. 校验有效的 `AppEntitlement`。
4. 校验 Deployment 存在且 `status = running`；`stopped`、`degraded`、`failed` 或不存在可用部署返回 409 `deployment_not_running`。
5. 校验 team/org Task 配额。
6. 创建 Task，写入 `team_id`，并绑定当前 Deployment 的 `release_id`。

测试 `D3 task creation gate checks permission, entitlement, deployment, membership and quota before binding release` 覆盖：

- auditor 使用不存在的 `app_id` 仍先得到 403 `app.use`，证明无资源存在性探测。
- 无 entitlement 返回 403 `app_entitlement_required`。
- 跨团队成员创建返回 403，并存在 `authz.denied` 审计。
- 配额不足返回 409 `task_quota_exceeded`。
- 正常路径写库的 `team_id`、`release_id`、`state=queued` 与 API 返回一致。

### 暂停/恢复与历史追溯（E7/C4）

- Deployment stop 后直接以该 `deployment_id` 创建 Task 返回 409 `deployment_not_running`。
- stop 前已创建的 Task 仍可详情读取，Task 列表保留全部历史。
- 回滚 Deployment 后，新 Task 绑定新 Release；旧 Task、旧 Run、旧 Artifact 的 `release_id` 与关联关系保持不变。
- 恢复 running 或创建新的 running Deployment 后可继续创建 Task。
- 直接数据库断言验证 Task/Release、Run/Release、Artifact/Run/Task、Event/Run 血缘均保留。

对应测试：`E7/C4 stopped deployments reject new tasks while rollback retains historical task, run and artifact lineage`，以及 PG 用例 `direct SQL verifies task/run/artifact/event lineage survives deployment completion`。

### 状态、取消、幂等与审计

- Task/Run 状态为 `queued|running|succeeded|failed|cancelled`；非法 Run 状态迁移返回 409 `invalid_state_transition`。
- Task 创建、Run 创建/状态迁移、Artifact 创建和 Task 取消均写 `task_events` 与审计。
- 取消仅接受 queued/running Task；重复取消幂等返回 `cancelled=false`。
- 取消级联把所有 queued/running Run 标记为 cancelled；running Run 的后续终态回调仍可落库，但 Task 保持 cancelled。
- Run 创建、状态回调和 Artifact 回调均要求 8-200 字符 `Idempotency-Key`；同 key 不同 payload 返回 409 `idempotency_conflict`，重复 payload 返回原结果并带 `Idempotency-Replayed: true`。
- auditor 详情不返回 Task `input` 与 Artifact `storage_ref`，只返回元数据、Run 摘要和事件元数据。

SQLite/API 测试 `internal callbacks are authenticated and idempotent; cancel cascades and auditor receives metadata only` 覆盖鉴权、重放、冲突、取消级联、auditor 脱敏、事件 append-only 和审计计数。

## RLS 与审计证据

PG 测试文件：`apps/control-plane/test/p1-task-run-artifact-pg.test.ts`。

- 无 tenant context 时，`tasks`、`task_runs`、`task_artifacts`、`task_events` 均返回零行。
- Tenant A 设置 `app.org_id` 后只能看到本租户一行；Tenant B 不能看到 Tenant A 的 Task/Run/Artifact/Event。
- 复合外键拒绝跨租户 team/deployment 的 Task 插入，错误码 `23503`。
- Task Release 绑定更新被触发器拒绝，错误码 `55000`。
- `opencode_app` 对 Task 事件的 UPDATE/DELETE 被拒绝，错误码 `55000`。
- 直接 SQL 验证回滚后的旧 Task/Run/Artifact/Event 仍保持原 Release 血缘。

SQLite/API 测试直接检查：

- `audit_logs` 中 `work.task.created`、`work.task.cancelled`、`work.run.running`、`work.run.cancelled`、`work.run.succeeded`、`work.artifact.created` 各有记录。
- Task 创建后至少写入 queued 事件；Run/取消/终态回调追加事件，事件总数不少于 6。
- `task_events` UPDATE/DELETE 均被 SQLite trigger 拒绝。

## Runtime 后续接入契约

内部调用统一使用 `Authorization: Bearer <INTERNAL_SERVICE_TOKEN>`，并使用 `Idempotency-Key`。当前 P1 只提供契约和持久化，不启动 runtime harness。

1. `POST /internal/tasks/:id/runs`
   - 请求体可携带 runtime 所需参数；Task 必须仍接受 Run。
   - 返回 201 创建 `queued` Run；重放返回 200。Run 的 `release_id` 强制继承 Task。
2. `POST /internal/runs/:id/status`
   - body：`state`（running/succeeded/failed/cancelled）、可选 `usage`、`error`、`started_at`、`ended_at`（epoch milliseconds）。
   - 返回 Run、Task 当前状态与 `replayed`；终态回调可在 Task 已取消后结束 Run，但不得把 Task 从 cancelled 改回其他状态。
3. `POST /internal/runs/:id/artifacts`
   - body：`kind`、`storage_ref`、64 位小写十六进制 `sha256`、非负整数 `size`。
   - 返回 Artifact；`org_id`、`task_id` 由 Run 血缘确定，不接受调用方覆盖。

## 本地验证

执行日期：2026-12-09。

```text
bun test apps/control-plane/test/p1-task-run-artifact.test.ts
  3 pass, 0 fail, 113 expectations
bun test apps/control-plane/test/p1-task-run-artifact-pg.test.ts
  0 pass, 6 skip, 0 fail（本机未设置 TEST_POSTGRES_URL）
bun run typecheck
  PASS
bun run lint
  PASS
bun run test
  156 pass, 3 skip, 0 fail, 856 expectations
bun run test:all
  346 pass, 36 skip, 0 fail
```

PG 用例在 GitHub CI 的 PostgreSQL 16 服务中执行，CI 结果见下方“CI 与 PR 证据”。

## 与 v3.1 / 冻结基线的偏差与已知限制

- Task 配额检查与 Task 插入不是同一原子事务；并发创建在极端情况下可能同时通过配额判断。
- Artifact 回调当前允许在 Run 结束前写入，未限制为仅终态 Run。
- `viewer`/`builder` 的 Task 列表默认只返回本人创建的任务；team_admin 返回其管理团队，org_admin/auditor 返回全租户。
- Task 的 app/deployment/release 外键不级联删除，以保留历史；因此删除仍有 Task 历史的 App/Deployment 会被数据库阻止，后续需要明确历史保留/归档策略。
- 内部回调先以平台数据库连接查找 Task/Run 的 `org_id`，再进入租户事务；访问控制依赖服务 token，不使用用户 session。
- PG append-only trigger 对 `opencode_app` 强约束，但受信任的 platform/migration 角色仍可进行租户清理；SQLite trigger 对应用路径同样强制 append-only。
- `work.artifact.share` 已进入权限矩阵，但 P1 尚无独立分享 endpoint。
- 未修改 M4b2a 的 Deployment/Release 契约；Task 只消费其现状状态和 Release 标识。

## CI 与 PR 证据

- 实现提交：`5498953`（测试清理修正）；功能实现提交：`83cb536`。
- PR：https://github.com/SuHong615/opendream-cloud/pull/24
- PostgreSQL CI：GitHub Actions run `48104877780` / job `147613789540` 成功；PG 用例已加入显式 PostgreSQL 步骤。
- 全量 CI：GitHub Actions run `48104877780` 成功。