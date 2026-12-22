# P1 FileSpace / CloudFile 最小真实内核交付报告

- 分支：`p1-filespace-core`
- 基线：`main@acd966c`（P0-M6 cross-device 合入后）
- 迁移：PostgreSQL `0024_p1_filespace.sql`，SQLite `0022_p1_filespace.sql`
- 编号分配：main 当前 PG 最大 0023、SQLite 最大 0021；FileSpace 顺延 PG 0024 / SQLite 0022。
- 范围：补齐 P1 条目 28（FileSpace/CloudFile 最小真实内核 M4d）。只改 control-plane 文件空间相关代码、迁移、测试与文档；未触碰 `apps/desktop`、`apps/mobile`、`apps/console` 或 `services/*`。

## 交付内容

### 数据模型与租户边界

- 新增 `filespaces`、`cloud_files` 两表，均带 `org_id`，PostgreSQL 下启用 `ENABLE ROW LEVEL SECURITY` 与 `FORCE ROW LEVEL SECURITY`，策略为 `org_id = NULLIF(current_setting('app.org_id', true), '')`。
- `filespaces` 通过 `(team_id, org_id) → teams(id, org_id)` 复合外键阻止跨租户团队引用；`cloud_files` 通过 `(filespace_id, org_id) → filespaces(id, org_id)` 阻止跨租户 FileSpace 引用。
- 团队不是安全边界；隔离由 org FORCE RLS + 复合外键 + 应用层 `isTeamMember`/`isTeamAdmin` ACL 共同保证。
- `filespaces` 含 `retention_days`（默认 30，`CHECK >= 1`）；软删除通过 `deleted_at` 标记，不销毁元数据。
- `cloud_files` 存元数据（path/name/is_dir/content_type/size/sha256/storage_key），字节由对象存储适配器持有。
- 两表 `GRANT SELECT, INSERT, UPDATE, DELETE TO opencode_app, opencode_platform`，并带 `COMMENT ON TABLE`。
- 新增 `filespace.read/create/write/delete` 权限，同步到 `packages/shared/src/permissions.ts`、两套 `role_permissions` 迁移与 `/api/v1/me.permissions`（经 `roles`/`role_permissions` 权威表读取）。

### 对象存储适配器（真实字节，不 mock 成功）

- `FileStorage` 接口：`{ kind, put, get, delete }`。
- 生产走 `S3FileStorage`（`@aws-sdk/client-s3`），复用已有 `S3_*` 环境变量（`S3_ENDPOINT`、`S3_BUCKET`、`S3_ACCESS_KEY`、`S3_SECRET_KEY`、`S3_REGION`、`S3_FORCE_PATH_STYLE`、`S3_PREFIX`）。未配置 S3 时生产上传拒绝，绝不返回假成功。
- 测试/本地无 S3 时用 `InMemoryFileStorage`（每个 AppContext 共享同一 Map，upload→download 闭环）。
- storage key = `${S3_PREFIX}/${orgId}/${filespaceId}/${path}`；sha256 由 Node `createHash` 计算。

### API 与权限

注册 8 个端点到路由快照与 OpenAPI：

- `POST /api/v1/filespaces`（create）
- `GET /api/v1/filespaces`（list，支持 `team_id`/`limit`/`offset`）
- `GET /api/v1/filespaces/:filespaceId`
- `DELETE /api/v1/filespaces/:filespaceId`
- `GET /api/v1/filespaces/:filespaceId/files`（directory 列表，`directory` 前缀过滤）
- `POST /api/v1/filespaces/:filespaceId/files`（upload，JSON `{path, content, content_type?, encoding: base64|utf8}`）
- `GET /api/v1/filespaces/:filespaceId/files/:fileId`（download，回传字节与 `x-content-sha256`）
- `DELETE /api/v1/filespaces/:filespaceId/files/:fileId`

安全约束：

- 服务端只信任会话派生的 `principal.orgId`，不信任任何 `x-oc-*` 客户端头。
- 跨租户 id 经 org 范围查询返回 undefined → 404，不泄露存在性。
- 同租户跨团队：`requireFileSpaceScope` 校验 `org_admin` 放行、`auditor` 只读放行、`team_admin` 需是该 team 管理员、否则需团队成员；拒绝写 `authz.denied` 审计并返回 403。
- 路径规范化 `normalizeCloudPath` 阻断绝对路径、`..`/`.` 段、反斜杠、空段与控制字符。
- `assertAllowedContentType` 白名单校验（约 15 种），否则 415 `unsupported_media_type`。
- 上传体积上限 `MAX_CLOUD_FILE_BYTES = 1_000_000`（低于 1 MiB bodyLimit），超限 413 `payload_too_large`。
- 审计动作：`filespace.create`、`filespace.delete`、`cloudfile.upload`、`cloudfile.download`、`cloudfile.delete`，以及拒绝时 `authz.denied`。

### 角色矩阵

| 权限 | org_admin | team_admin | builder | operator | viewer | auditor |
| --- | --- | --- | --- | --- | --- | --- |
| filespace.read | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| filespace.create | ✓ | ✓ | ✓ | — | — | — |
| filespace.write | ✓ | ✓ | ✓ | — | — | — |
| filespace.delete | ✓ | ✓ | — | — | — | — |

## RLS 与审计证据

SQLite HTTP 测试：`apps/control-plane/test/p1-filespace.test.ts`。

- 完整纵向闭环：create → list → upload → list-directory → download（字节与 sha256 一致）→ 软删除文件 → 软删除空间，每步校验审计计数。
- 跨租户：GET/DELETE filespace、GET files、GET file 均为 404。
- 同租户跨团队：viewer 读 403、builder 写 403，且 `authz.denied` 审计带 `reason`。
- 路径穿越/绝对路径/反斜杠/双斜杠/`.` 段全部 400；超大 413；不支持 content-type 415。
- 角色：operator/viewer 可读不可写；auditor 可读不可删。

PG 测试：`apps/control-plane/test/p1-filespace-pg.test.ts`（加入 CI 显式 PG 步骤）。

- 无 tenant context 时 `filespaces`/`cloud_files` 零行；双租户互不可见。
- 复合外键拒绝跨租户 team 与跨租户 filespace 引用，错误码 `23503`。
- 权限目录断言每个角色被播种到 `role_permissions`。

## 未实现 / 后续（M4d 最小内核之外）

以下项不在本次交付范围，已在 `apps/control-plane/KNOWN_GAPS.md` 登记：

- **版本历史**（文件多版本/回滚）：未实现，`cloud_files` 单路径单行 upsert。
- **病毒扫描**（上传时安全扫描）：未实现。
- **公开发布/分享**（外链、公开 URL、跨组织分享）：未实现，仅租户内团队范围可见。
- **Pod 保留**（FileSpace 关联工作区/容器/Pod 保留策略）：未实现，`retention_days` 仅定义空间级保留窗口，尚未接后台 purge 任务。
- 后台 purge：`retention_days` 已建模，但清理过期软删除行的 cron/job 未接。
- 目录对象（`is_dir`）当前无显式创建端点，仅上传文件；目录列表由 path 前缀推导。

## 本地验证

```text
bun run --cwd apps/control-plane typecheck   PASS
bun test apps/control-plane/test/p1-filespace.test.ts  5 pass, 0 fail
bun test apps/control-plane/test/p1-filespace-pg.test.ts  0 pass, 4 skip（本机未设置 TEST_POSTGRES_URL）
```

PG 用例在 GitHub CI 的 PostgreSQL 16 服务中执行，结果见“CI 与 PR 证据”。

## CI 与 PR 证据

- 实现提交 / PR：见 PR 链接。
- PostgreSQL CI：GitHub Actions run 待回填；PG 用例已加入 `.github/workflows/ci.yml` 显式 PostgreSQL 步骤。
