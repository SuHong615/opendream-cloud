# OpenDream Cloud

> **企业 AI 工作与开发平台。** 把企业知识、能力、流程、数字员工、数字军团与云端运行环境放进同一套可治理的平台，让员工使用应用、让 Builder 构建与发布、让管理员统一治理。

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Status](https://img.shields.io/badge/status-P0%20Preview-yellow.svg)](docs/02-architecture/ARCHITECTURE.md)
[![Bun](https://img.shields.io/badge/runtime-Bun%201.4%2B-black.svg)](https://bun.sh)
[![Node](https://img.shields.io/badge/runtime-Node%2022%2B-339933.svg)](https://nodejs.org)
[![Helm](https://img.shields.io/badge/deploy-Helm-0f1689.svg)](deploy/helm/opendream-cloud/Chart.yaml)

> [!WARNING]
> **当前阶段：P0 Governed Platform Preview，非生产级。** P0 只承诺身份、租户隔离、六角色、Team ACL、RLS、能力授权、工作区权益、配额、审计与成本治理等平台底座；不承诺生产 SLA、企业级高可用，也不把 P1 应用运行闭环提前写成“已完成”。

> [!NOTE]
> README 以 **产品设计 v3.1** 为产品口径，以当前 `main` 代码与验收证据为能力口径。页面存在、目录存在或容器可启动，都不自动等于对应业务闭环已完成。

> **独立项目声明：** OpenDream Cloud 不是 opencode 官方产品；LoopForge 为独立实现，与 Tencent/LoopForge 无隶属关系。

## 1. 产品定位

OpenDream Cloud 不是聊天框，也不是单点 Agent 搭建器。它要解决的是企业 AI 的四件事：

1. **员工如何使用 AI 完成工作**：从应用中心发起 Task，获得 Run、Artifact、文件和审批。
2. **Builder 如何构建与交付**：用数字员工、Workflow、Application、数字军团组织业务能力，并在发布后部署运行。
3. **企业系统如何接入**：通过统一 MCP 网关连接 OA、ERP、CRM、工单、文档库、数据库与现有 API。
4. **组织如何治理**：身份、Team、权限、数据、工具、文件、运行环境、审计和成本只有一个可追溯的权威。

P0 的目标是先证明**治理底座**可信；P1 的目标是打通**企业知识运营数字军团**这一条真实纵向闭环；P2/P3 再扩大军团规模、跨端离线能力和低代码/全代码生态。

## 2. 产品结构

### 2.1 四层业务

| 业务层 | 面向谁 | 主要职责 |
| --- | --- | --- |
| **Work** | 普通员工、业务使用者 | 使用应用和数字员工、发起任务、查看结果与文件、完成审批、进入数字军团 |
| **Studio** | Builder、交付团队 | 构建数字员工、Workflow、Application、数字军团，完成测试、评测、发布、部署与回滚 |
| **Library** | 团队与组织 | 共享知识、模板、能力、模型、MCP 连接和已发布 Release |
| **Admin** | Team Admin、Org Admin、Auditor | 治理身份、Team、权限、MCP、运行面、文件、安全、审计与成本 |

四层业务是产品信息架构，不是技术部署分层。Library 不是第四个外部门户。

### 2.2 三个外部门户与三种终端

| 外部门户 | 入口职责 |
| --- | --- |
| **Work** | 员工使用应用、数字员工和数字军团，处理任务与审批 |
| **Studio** | Builder 创建、测试、发布和部署 AI 资产 |
| **Admin** | 管理员治理租户、权限、MCP、文件、运行与成本 |

| 终端 | 定位 | 权威边界 |
| --- | --- | --- |
| **Cloud Web** | 完整工作台、Studio 与治理台 | 身份、授权、配置、状态与审计的权威端 |
| **Desktop** | 本地文件、IDE/终端、设备能力、缓存与离线队列 | 不持有第二份租户真相；P1 不做完整离线写入 |
| **Mobile** | 任务、审批、通知、轻应用、文件查看与军团看板 | P1 只做查看、审批、通知与轻应用；完整离线同步放 P2 |

Cloud 始终是唯一权威状态源。桌面与移动通过设备注册、增量游标、幂等操作和冲突处理协同，不能各自维护可写的业务事实。

### 2.3 产品主链

```text
业务场景
  → Digital Employee / Workflow / Application / Digital Legion
  → 统一不可变 Release
  → Deployment（shared / dedicated）
  → Task → Run → Artifact
  → Work / Library / Admin 使用与治理
  → Cloud / Desktop / Mobile 连续协作
```

## 3. v3.1 核心对象

| 对象 | 产品语义 | 事实源 |
| --- | --- | --- |
| **Team** | 人的组织与授权域，承载成员、ACL、团队归属 | control-plane |
| **Digital Employee** | 可发布的数字员工，绑定模型、知识、工具、提示词与权限 | control-plane |
| **Application** | 员工使用、Builder 构建、Admin 治理的应用对象 | control-plane |
| **Workflow** | 可发布、可运行、可治理的编排资产 | control-plane |
| **Digital Legion** | 场景级 AI 运营资源，通过显式绑定组合员工、工具、知识、应用与流程 | control-plane |
| **Release** | Employee / Application / Workflow / Legion 的统一不可变版本 | control-plane，只追加 |
| **Deployment** | 将已发布 Release 投递到 shared 或 dedicated 运行环境的产品对象 | control-plane API |
| **Pod** | dedicated Deployment 的实现投影，不是用户可独立操作的产品对象 | operator |
| **Workspace** | Builder 的独立执行权益，与 Application Deployment 分离 | control-plane + runtime |
| **MCP Connection / Tool / Policy** | 企业系统接入、工具目录与调用策略 | control-plane |
| **FileSpace / CloudFile** | 个人、团队、项目、应用、Pod 文件空间与文件版本 | control-plane + 对象存储 |
| **Task / Run / Artifact** | 用户任务、运行过程与交付物 | control-plane + runtime |
| **Device / SyncSession** | 设备、缓存、同步游标与撤权清理 | control-plane |

### 3.1 硬约束

- **Team 是人的授权域，Legion 是 AI 运营资源。** Legion 不建立自己的成员树或角色体系；成员、工具、知识、应用必须显式绑定，不能从 Team 成员关系推断工具权限。
- **Pod 不是产品对象。** 用户管理的是 Deployment、运行状态、资源与文件；Pod/PVC 只是 dedicated 模式的执行投影。
- **Workspace 与 Deployment 分离。** Workspace 是 Builder 执行权益；Application 的生产运行由 Deployment 管理。
- **Release 不可变。** Run 与 Deployment 必须绑定 `release_id`；暂停阻止新 Run，回滚切换旧 Release，热修创建新版本，历史 Run 与 Artifact 永不删除。
- **shared / dedicated 共用同一契约。** shared 使用请求级沙箱；dedicated 使用独立 Pod、PVC、NetworkPolicy 与 ResourceQuota，只差 runtime profile。
- **MCP 治理与执行分离。** Connection、Tool、Policy 在 control-plane；mcp-hub 只负责协议执行与连接，工具调用默认拒绝。
- **FileSpace 到 org 做 RLS，空间内用 ACL 与归属隔离。** Pod 文件随 Deployment 的 retention 策略保留、快照或销毁。
- **客户端不能自报身份。** 入站 `x-oc-*` 不被信任，授权事实只来自 session/principal；内部服务票据化属于 P1 前置。

### 3.2 唯一写入口

| 资源 | 唯一写入口 | 允许的执行/投影层 |
| --- | --- | --- |
| 用户、角色、Team、ACL、权益 | control-plane | UI、审计报表 |
| Employee、Application、Release、Legion、Binding | control-plane | runtime 只消费已发布 Release |
| Deployment | control-plane API | operator 执行并回写状态；Pod 是投影 |
| MCP Connection / Tool / Policy | control-plane | mcp-hub 只执行协议与连接 |
| FileSpace / CloudFile 元数据 | control-plane | 对象存储保存内容，扫描服务回写状态 |
| Task / Run / Artifact | control-plane | runtime 执行并回写结果 |
| Device / SyncSession | control-plane | 桌面/移动仅本地缓存 |

## 4. 应用中心、部署与文件

### 4.1 App Center

App Center 是 Work 内的一级能力，路由为 `/work/apps`，不是第四个外部门户：

- `/work/apps`：员工发现、申请、使用应用；
- `/studio/apps`：Builder 构建、评测、发布和部署；
- Admin：治理应用、发布权、部署权、配额和审计。

权限至少拆分为 `app.read/use/create/manage/publish/deploy` 与 `app.deployment.read/manage`。`app.publish` 只负责 Release；`app.deploy` 只负责创建/重建 Deployment；Deployment 的状态、停止、回滚和删除由 `app.deployment.read/manage` 管理。

### 4.2 Deployment / Runtime

```text
Release(published)
  → Deployment(shared | dedicated)
  → RuntimeProfile（资源、网络、存储、配额、安全上下文）
  → operator 执行
  → 状态/事件/审计回写 control-plane
```

P0 只展示真实 Deployment/Runtime 空态。实际生产部署、dedicated Pod、PVC、NetworkPolicy 和 operator 闭环仍按 M4b1/M4b2b 分阶段交付，不能把 Mock Runner 或假 running 当作生产证据。

### 4.3 FileSpace

FileSpace 规划覆盖个人、团队、项目、应用和 Pod 文件空间，提供上传、版本、预览、分享、配额、扫描与 retention。P0 只做空间注册壳和只读列表；P1 才做真实上传、版本、扫描、共享和 Pod 文件生命周期。

## 5. 架构总览

下列分层描述**内部职责**，不是用户导航，也不表示每个服务都已完成。

```text
┌──────────────────────────────────────────────────────────────────────┐
│ 接入层    Cloud Web / Desktop / Mobile / API Gateway                  │
│           用户请求、身份入口、设备同步与边缘鉴权                        │
├──────────────────────────────────────────────────────────────────────┤
│ 产品面    Work / Studio / Library / Admin                             │
│           使用、构建、共享与治理；不是技术分层                          │
├──────────────────────────────────────────────────────────────────────┤
│ 控制面    control-plane                                               │
│           身份、Team、权限、Release、Deployment、MCP、File、审计、配额  │
├──────────────────────────────────────────────────────────────────────┤
│ 执行面    operator / workspace runtime / harness / workflow engine    │
│           工作区、Pod、运行、工具循环、任务与编排                        │
├──────────────────────────────────────────────────────────────────────┤
│ 连接面    MCP Hub / 企业系统适配 / 对象存储 / 模型网关                  │
│           协议执行、连接、内容存储与模型访问；不持有治理真相             │
├──────────────────────────────────────────────────────────────────────┤
│ 质量面    AgentLoop / evaluation / experiment / replay / security      │
│           Trace、评测、实验、回放、质量与发布门禁                        │
├──────────────────────────────────────────────────────────────────────┤
│ 基础设施  PostgreSQL / Redis / NATS / S3 / KMS / Observability         │
└──────────────────────────────────────────────────────────────────────┘
```

架构原则：

- 控制面与数据面分离；控制面故障不阻断已运行工作区，数据面故障不污染控制面真相。
- 声明式 + reconcile；control-plane 写期望态，operator 负责收敛并回写。
- 默认拒绝：网络、工具、权限、模型、文件、部署与高成本资源都先拒绝，再按授权放开。
- 每个资源只有一个权威写入口；出现第二个权威时先修结构，不加功能。
- 一切角色、资源授权、发布、部署、文件、工具调用、成本与异常都可审计。

## 6. 多租户与安全

| 边界 | 约定 |
| --- | --- |
| **Tenant** | `org_id` 即 Tenant，不引入第二套 `tenant_id` 命名 |
| **数据库隔离** | PostgreSQL `ENABLE` + `FORCE ROW LEVEL SECURITY`；请求角色无 `BYPASSRLS` |
| **Team** | Team 是授权域，不是第二层 RLS；使用 ACL + `(team_id, org_id)` 复合外键防跨租户引用 |
| **六角色** | `org_admin`、`team_admin`、`builder`、`operator`、`viewer`、`auditor` |
| **资源授权** | 角色权限之外，使用 CapabilityGrant、AppEntitlement、ToolPolicy 等资源级授权 |
| **审计与成本** | 控制面记录用量、配额、审计和成本归属；未知归属不得静默丢弃 |
| **跨租户响应** | 统一返回 404，不泄露资源存在性；同租户跨团队无权限返回 403 并写 `authz.denied` |

生产安全基线：

- 会话保存在服务端；客户端不能通过请求头扩权。
- 生产环境拒绝四个内置默认 secret；`MODEL_SECRET_KEY` 必须显式注入且至少 32 字符。
- memory/experience 用户门面只信任 session，不接受客户端自报租户身份。
- 应用仓储显式按 `org_id` 查询，RLS 作为兜底防线，而不是唯一防线。
- 高风险资源与工具默认拒绝；失败关闭，不自动降级到 Mock 或示例业务数据。

## 7. 当前能力与阶段状态

状态口径：

- **P0 真实**：已有真实数据模型、API/服务路径和可验证运行逻辑。
- **P0 壳 / 真实空态**：只有注册入口、页面骨架或真实空态，不代表业务闭环已完成。
- **进行中**：已有实现或契约，但尚未满足里程碑验收门。
- **P1 规划**：尚未交付，不进入 P0 承诺。

| 能力 | 当前状态 | 说明 |
| --- | --- | --- |
| 身份 / 组织 / Team / Session / SCIM | **P0 真实** | 六角色、组织切换、会话吊销与 Team ACL |
| 模型中心与能力目录 | **P0 真实** | provider/model/policy、capability/version/grant |
| RLS / CI / 部署门禁 | **P0 真实** | FORCE RLS、default-deny、Helm 配置校验、workspace typecheck |
| Workspace 权益与控制面状态 | **P0 真实** | `workspace_entitlements`、创建/启动 gate、配额与审计 |
| Workspace 真实隔离运行链路 | **进行中** | M4b1 正在补 namespace、ResourceQuota、NetworkPolicy、PVC 与生命周期；不以 Mock 作为完成证据 |
| M2.5 产品验收 | **待修复复验** | 代码已合入，但共享角色契约、权限感知导航、usage `group_by` 仍按验收门修复 |
| 审计 / 用量 / 配额 | **P0 真实 / 部分待收口** | 基础记录可用；成本聚合的 org/workspace/unattributed 证据随 M2.5 验收门收口 |
| App Center | **P0 壳 / 真实空态** | `/work/apps`，无假应用、无假运行 |
| Digital Employee / Legion | **P0 壳 / 真实空态** | 可进入真实空态，不可宣称已运行 |
| MCP Connection / Tool | **P0 壳 / 真实空态** | 默认拒绝；写工具和真实企业连接属于 P1 |
| FileSpace | **P0 壳 / 只读列表** | 上传、版本、扫描、分享属于 P1 |
| App Release / Deployment / Runtime | **进行中** | M4b2a 控制面契约在跑；M4b2b 等 M4b1 后接 operator 与 dedicated Pod |
| Knowledge / Workflow / Device Sync / Legion 首场景 | **P1 规划** | 按依赖顺序推进，不以页面占位代替契约与证据 |

> **诚实边界：** M2.5 代码合入不等于产品验收通过；Workspace entitlement 合入不等于真实 Pod 已交付；App Center 有路由不等于应用可部署；README 不替任何未过门的能力背书。

## 8. 路线图

已完成或已合入：

| 里程碑 | 结果 |
| --- | --- |
| **M1** | 控制面 PostgreSQL、FORCE RLS、Team 与能力目录基础建模 |
| **M2** | 企业身份与授权、组织/Team、Session、SCIM、六角色 |
| **M3** | 能力目录、CapabilityGrant、模型策略与用量归属 |
| **S0** | 生产 secret 护栏、删除 memory 身份头兜底 |
| **G1 / G2** | 部署配置门禁、表级 RLS 断言、default-deny RLS |
| **M4a** | WorkspaceEntitlement、权益 API、工作区创建/启动 gate |
| **M2.5** | Console 契约、Team ACL、`team_id` 与成本归属代码已合入；**产品验收待 A3/E4/D8 修复后复验** |

进行中：

| 里程碑 | 状态 |
| --- | --- |
| **M4b1** | 数据面隔离与工作区生命周期（namespace、配额、网络、PVC） |
| **M4b2a** | Application / Release / RuntimeProfile / Deployment / AppEntitlement 控制面契约 |
| **M4b2b** | operator 扩展与 dedicated Pod，等待 M4b1 落地 |

规划中：

| 里程碑 | 目标 |
| --- | --- |
| **M4c** | 企业 MCP Gateway：连接、工具、策略、审批、审计与内部票据 |
| **M4d** | FileSpace / CloudFile：上传、版本、扫描、共享与 Pod retention |
| **M5** | v3 产品壳：Work / Studio / Admin 路由与权限感知导航 |
| **M6** | Cloud / Desktop / Mobile 最小协同：审批、查看、通知与轻应用 |
| **M7** | 企业知识运营数字军团首场景 |

首个 P1 纵向闭环固定为：管理员接入真实 MCP 系统 → Builder 构建知识库、两个数字员工、一个 Workflow、一个知识应用 → 发布不可变 Release → shared + dedicated 部署 → 员工从 App Center 发起 Task → Run 使用授权知识、MCP 与 FileSpace → 生成 Artifact/CloudFile → 手机审批 → 军团交接或升级 → 审计、成本、暂停、回滚与越权验证全部有证据。

## 9. 双模部署

同一份代码、同一个 Helm Chart `deploy/helm/opendream-cloud`，通过两套 values profile 交付：

| 模式 | 用途 | 边界 |
| --- | --- | --- |
| **shared** | 标准云服务 | 单实例承载多个 `org_id`，依赖 PostgreSQL FORCE RLS、控制面授权与会话隔离 |
| **dedicated** | 大客户独立实例 | 独立 Helm release 与租户边界，可按合同独立数据库、对象存储、密钥和网络 |

shared 与 dedicated 不维护代码分支，也不维护两份领域模型。差异只进入部署 values、容量、密钥和基础设施参数。双模部署是交付模型，不等于当前已经达到生产级运维标准。

## 10. 快速开始

本机要求：

- Bun `1.4+`
- Node `22+`
- Docker Compose v2

从仓库根目录启动本地栈：

```bash
bun --version
node --version
bun install
docker compose -f deploy/local/docker-compose.yml up -d --build
docker compose -f deploy/local/docker-compose.yml ps
curl http://localhost:4000/healthz
```

本地入口：

| 入口 | 地址 | 说明 |
| --- | --- | --- |
| Cloud Web | `http://localhost:3000` | 本地使用 dev-login，任意邮箱仅用于开发 |
| control-plane API | `http://localhost:4000` | `/healthz`、`/api/v1/*` |
| 工作区网关 | `http://localhost:8080` | 本地 `w-<id>.localhost:8080` |
| PostgreSQL | `localhost:55432` | 本地开发数据库 |

本地 compose 内包含仅用于开发的默认 secret，禁止用于 staging 或生产。完整说明见 [本地部署文档](docs/05-delivery/LOCAL-DEPLOYMENT.md) 与 [deploy/local/README.md](deploy/local/README.md)。

## 11. 仓库结构

```text
apps/console              Cloud Web 控制台
apps/control-plane        身份、租户、授权、Release/Deployment、审计与配额
apps/desktop              Desktop Companion
services/*                执行、编排、MCP、能力、质量与基础设施服务
packages/shared           共享权限定义与运行时类型
packages/schema           协议与数据 schema
packages/contracts        跨服务契约
deploy/local              本地 Docker Compose
deploy/helm               同 Chart 的 shared/dedicated 部署基线
deploy/gateway            API/工作区网关配置
docs/02-architecture      架构、数据模型、OpenAPI、安全与 ADR
docs/03-design            产品、信息架构、UX 与设计系统
docs/05-delivery          部署、测试、验收与运维
scripts/*                 开发、构建、验证与门禁脚本
tests/*                   跨模块与租户隔离测试
```

`services/*` 中同时存在已完成服务、P0 壳和 P1 预留目录。目录存在或容器可启动，不自动等于对应产品对象已完成。

## 12. 文档索引

| 主题 | 文档 |
| --- | --- |
| 总体架构与关键数据流 | [docs/02-architecture/ARCHITECTURE.md](docs/02-architecture/ARCHITECTURE.md) |
| 数据模型、租户键与 RLS | [docs/02-architecture/DATA-MODEL.md](docs/02-architecture/DATA-MODEL.md) |
| API 契约 | [docs/02-architecture/openapi.yaml](docs/02-architecture/openapi.yaml) |
| 安全模型 | [docs/02-architecture/SECURITY.md](docs/02-architecture/SECURITY.md) |
| 架构决策记录 | [docs/02-architecture/adr/README.md](docs/02-architecture/adr/README.md) |
| 产品与信息架构 | [docs/PRODUCT-GUIDE.md](docs/PRODUCT-GUIDE.md) · [docs/03-design/IA.md](docs/03-design/IA.md) |
| P0 已知缺口 | [apps/control-plane/KNOWN_GAPS.md](apps/control-plane/KNOWN_GAPS.md) |
| 本地部署与端口 | [docs/05-delivery/LOCAL-DEPLOYMENT.md](docs/05-delivery/LOCAL-DEPLOYMENT.md) |
| 测试与验收 | [docs/05-delivery/TEST-PLAN.md](docs/05-delivery/TEST-PLAN.md) · [docs/05-delivery/ACCEPTANCE.md](docs/05-delivery/ACCEPTANCE.md) |
| 全部文档 | [docs/README.md](docs/README.md) |

## 13. 质量、许可证与贡献

- 自研代码使用 [Apache-2.0](LICENSE)，第三方组件保留各自许可证；不改动 `LICENSE` 与 `NOTICE` 的既有授权声明。
- 质量基线：`bun run test:all`、workspace typecheck、`bun run lint`、`bun run check:license` 与 GitHub CI。
- 安全漏洞与披露流程见 [SECURITY.md](SECURITY.md)。
- 贡献规范见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
- 文档与产品坚持阶段诚实原则：不伪造运行结果、可用能力、审批链路或生产就绪度；Mock 只能用于测试或显式开发模式。
- OpenDream Cloud 不是 opencode 官方产品；LoopForge 为独立实现，与 Tencent/LoopForge 无隶属关系。