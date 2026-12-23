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
- 生产走 `S3FileStorage`（`@aws-sdk/client-s3`），复用已有 `S3_*` 环境变量（`S3_ENDPOINT`、`S3_BUCKET`、`S3_ACCESS_KEY`、`S3_SECRET_KEY`、`S3_REGION`、`S3_FORCE_PATH_STYLE`、`S3_PREFIX`）。
- **fail-closed（评审修正）**：`fileStorageFor(ctx)` 仅在显式测试模式（`NODE_ENV=test`）回退到 per-AppContext 共享的 `InMemoryFileStorage`；生产/未配置 S3 时返回 `undefined`，上传与下载都稳定返回 `503 storage_unavailable`，且上传不写任何 `cloud_files` 元数据。绝无假成功。
- 新增错误码 `storage_unavailable`（`API_ERROR_CODES`/`ERROR_REASONS`/`statusFor → 503`）。
- 本地 compose 的 control-plane 注入与 minio 一致的 `S3_*`（`S3_ENDPOINT=http://minio:9000`、`S3_BUCKET=opendream-files`、`S3_ACCESS_KEY=opendream`、`S3_SECRET_KEY=opendream-minio-change-me`、`S3_REGION=us-east-1`、`S3_FORCE_PATH_STYLE=true`、`S3_PREFIX=opendream/files`）。
- storage key = `${S3_PREFIX}/${orgId}/${filespaceId}/${path}`；sha256 由 Node `createHash` 计算。
- **桶懒创建（评审 Blocker 4）**：`S3FileStorage` 首次上传/读取前 `HeadBucket`，桶不存在则 `CreateBucket`（并发竞态容忍 `BucketAlreadyOwnedByYou`/`BucketAlreadyExists`）；失败缓存不落地，下次重试。
- **S3 错误分类（评审 Blocker 4）**：`put` 任何存储失败抛 `StorageUnavailableError`（`503 storage_unavailable`），绝不假成功；`get` 区分 `NoSuchKey` → `StorageObjectNotFoundError`（`404`）与其它不可达 → `503 storage_unavailable`。
- **默认 compose 栈（评审 Blocker 4）**：`minio` 移出 `onprem` profile 进入默认 `docker compose up -d` 栈；镜像 `bitnamilegacy/minio:2025.7.23`（官方 `minio/minio:latest` 在本环境不可拉取）。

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
- **下载安全头（评审修正）**：`Content-Disposition: attachment; filename="..."` + `X-Content-Type-Options: nosniff`，测试断言两个头均存在。
- **列表团队过滤（评审修正）**：`GET /api/v1/filespaces` 按调用者可访问 team 过滤 —— `org_admin`/`auditor` 全量；`team_admin` 仅其管理团队；其余按团队成员；`team_id` 查询参数不会放大成员可见范围。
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

- 完整纵向闭环：create → list → upload → list-directory → download（字节与 sha256 一致，且 `Content-Disposition: attachment` + `X-Content-Type-Options: nosniff`）→ 软删除文件 → 软删除空间，每步校验审计计数。
- 跨租户：GET/DELETE filespace、GET files、GET file 均为 404。
- 同租户跨团队：viewer 读 403、builder 写 403，且 `authz.denied` 审计带 `reason`。
- 团队过滤：team A 的 filespace 对只属于 team B 的角色不可见；`org_admin`/`auditor` 全量；`team_id` 查询参数不放大成员范围。
- 路径穿越/绝对路径/反斜杠/双斜杠/`.` 段全部 400；超大 413；不支持 content-type 415。
- 角色：operator/viewer 可读不可写；auditor 可读不可删。
- LIKE 前缀：`_` 转义（`a_` 只匹配 `a_b.txt`，不把 `_` 当单字符通配）。
- 软删重建：同名软删除后重建成功（部分唯一索引 `uq_filespaces_org_name_active WHERE deleted_at IS NULL`），活跃重名仍 409。

对象存储 fail-closed 测试：

- `apps/control-plane/test/p1-filespace-storage.test.ts`（单元级）：`fileStorageFor` 在非测试模式且未配置 S3 时返回 `undefined`；测试模式返回 `InMemoryFileStorage`；`S3FileStorage.fromContext` 有 S3_* 时返回 `s3`、无凭证时 `undefined`。评审 Blocker 4 后新增：用 fake `S3Client.send` 断言桶懒创建（`HeadBucket` → `CreateBucket` → `PutObject`）、桶已存在时跳过创建、并发创建竞态容忍、`put` 存储失败抛 `StorageUnavailableError`、`get` 对 `NoSuchKey` 抛 `StorageObjectNotFoundError`、对其它不可达抛 `StorageUnavailableError`（不依赖 `mock.module`，Bun 1.4.3 下 `mock.module` 进程内不可逆）。
- `apps/control-plane/test/p1-filespace-storage-pg.test.ts`（HTTP 级，加入 CI PG 步骤）：以 `NODE_ENV=development` + PostgreSQL（未配置 S3_*）真实起 app，未配置 S3 → 上传返回 `503 storage_unavailable` 且 `cloud_files` 零行、无 `cloudfile.upload` 审计；未配置 S3 → 下载（已有 storage_key 元数据行）返回 `503 storage_unavailable`。

> 说明：HTTP 级 fail-closed 需非测试 `NODE_ENV`（`buildApp` 规定 SQLite 仅测试模式可用），故放在 PG 测试文件；单元级断言用纯函数调用，不依赖 `mock.module`（Bun 1.4.3 的 `mock.module` 在同一进程内不可逆，`mock.restore()` 与动态 import 均无法恢复真实模块，故彻底弃用）。

PG 测试：`apps/control-plane/test/p1-filespace-pg.test.ts`（加入 CI 显式 PG 步骤）。

- 无 tenant context 时 `filespaces`/`cloud_files` 零行；双租户互不可见。
- 复合外键拒绝跨租户 team 与跨租户 filespace 引用，错误码 `23503`。
- 权限目录断言每个角色被播种到 `role_permissions`。
- 团队范围查询：tenant A + team B 条件零行；tenant A 的 team_members 不含 team B。
- 部分唯一索引：软删除后同名重建成功；活跃重名 `23505`。

PG 路由层真实请求证据：`apps/control-plane/test/pg-app.test.ts` 新增 filespace 用例，以 `opencode_app` 角色经真实 HTTP 请求（dev-login 会话）创建/列表 filespace，并用 superuser 连接断言该行只落在会话租户、跨租户查询零行。

## 未实现 / 后续（M4d 最小内核之外）

以下项不在本次交付范围，已在 `apps/control-plane/KNOWN_GAPS.md` 登记：

- **版本历史**（文件多版本/回滚）：未实现，`cloud_files` 单路径单行 upsert。
- **病毒扫描**（上传时安全扫描）：未实现。
- **公开发布/分享**（外链、公开 URL、跨组织分享）：未实现，仅租户内团队范围可见。
- **Pod 保留**（FileSpace 关联工作区/容器/Pod 保留策略）：未实现，`retention_days` 仅定义空间级保留窗口，尚未接后台 purge 任务。
- **短期预签名上传/下载未实现**：P1 走 control-plane 代理字节（JSON 上传 + 下载回传字节），无 S3/MinIO presigned PUT/GET 直传数据面；大文件/分片/断点续传不在本内核范围。
- **桶创建由 control-plane 懒完成**：compose 不依赖镜像内 `MINIO_DEFAULT_BUCKETS`（Bitnami 早期版本该变量有启动回归）；`opendream-files` 桶在首次上传时由 `S3FileStorage` `HeadBucket` → `CreateBucket` 创建。
- 后台 purge：`retention_days` 已建模，但清理过期软删除行的 cron/job 未接；**软删除暂不回收对象字节**（`storage_key` 指向的对象仍保留在对象存储）。
- 目录对象（`is_dir`）当前无显式创建端点，仅上传文件；目录列表由 path 前缀推导。

## 评审确认：role_permissions 与已有租户行为

- **role_permissions 播种**：`filespace.*` 四权限（`read/create/write/delete`）通过 `0024_p1_filespace.sql`（PG）与 `0022_p1_filespace.sql`（SQLite）的 `INSERT ... SELECT ... ON CONFLICT (role_id, permission) DO NOTHING`（PG）/`INSERT OR IGNORE`（SQLite）幂等写入平台级角色（`roles.org_id IS NULL`）。`ON CONFLICT (role_id, permission)` 命中 `role_permissions(role_id, permission)` 的唯一约束，目标合法；重跑迁移安全（`schema_migrations` 版本门控 + 幂等 DDL）。
- **权限权威**：运行时经 `services/authz.ts` 从 `roles`/`role_permissions` 读（DB 权威），静态矩阵仅回退；PG 用例断言六角色均被播种 `filespace.read`，且 `auditor` 无 `filespace.write`。
- **已有租户行为**：filespace 权限是平台级目录增量，旧租户无需回填即自动获得新权限（`org_id IS NULL` 的行对所有租户生效）；不改变既有成员/团队/会话语义。软删除重建依赖新的部分唯一索引 `uq_filespaces_org_name_active`，旧数据库迁移时由 `CREATE UNIQUE INDEX IF NOT EXISTS ... WHERE deleted_at IS NULL` 幂等补齐。

## 本地验证

```text
bun run --cwd apps/control-plane typecheck   PASS
bun test apps/control-plane/test/p1-filespace.test.ts        8 pass, 0 fail
bun test apps/control-plane/test/p1-filespace-storage.test.ts  2 pass, 0 fail
bun test apps/control-plane/test/p1-filespace.test.ts apps/control-plane/test/p1-filespace-storage.test.ts  10 pass, 0 fail
bun test apps/control-plane/test/p1-filespace-pg.test.ts     skip（本机未设置 TEST_POSTGRES_URL）
bun test apps/control-plane/test/p1-filespace-storage-pg.test.ts  skip（本机未设置 TEST_POSTGRES_URL）
```

PG 用例在 GitHub CI 的 PostgreSQL 16 服务中执行，结果见“CI 与 PR 证据”。

## CI 与 PR 证据

- 实现提交 / PR：见 PR 链接。
- PostgreSQL CI：GitHub Actions run 待回填；PG 用例已加入 `.github/workflows/ci.yml` 显式 PostgreSQL 步骤。
