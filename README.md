# OpenDream Cloud

> **企业 AI 工作与开发平台。** 把企业知识、能力、流程与执行环境放进同一套可治理的平台，而不是再做一个聊天框或单点 Agent 搭建器。

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Status](https://img.shields.io/badge/status-P0%20Preview-yellow.svg)](docs/02-architecture/ARCHITECTURE.md)
[![Bun](https://img.shields.io/badge/runtime-Bun%201.4%2B-black.svg)](https://bun.sh)
[![Node](https://img.shields.io/badge/runtime-Node%2022%2B-339933.svg)](https://nodejs.org)
[![Helm](https://img.shields.io/badge/deploy-Helm-0f1689.svg)](deploy/helm/opendream-cloud/Chart.yaml)

> [!WARNING]
> **当前阶段：P0 Governed Platform Preview，非生产级。** 本阶段验证身份、租户隔离、能力授权、工作区权益、配额与审计等治理底座；不承诺生产 SLA、企业级高可用或 P1/P2 业务闭环。能力边界以 [架构说明](docs/02-architecture/ARCHITECTURE.md) 与 [Known Gaps](apps/control-plane/KNOWN_GAPS.md) 为准。

> **独立项目声明：** OpenDream Cloud 不是 opencode 官方产品；LoopForge 为独立实现，与 Tencent/LoopForge 无隶属关系。

## 1. 这是什么

OpenDream Cloud 面向企业，把“人如何工作”“员工如何构建 AI 能力”“组织如何治理资产与风险”放在同一个平台中。它的核心不是单个 Agent，而是：

- 多租户身份、权限、配额、审计和成本归属；
- 可复用的能力目录与资源级授权；
- 受权益和策略约束的工作区执行环境；
- 从构建、发布到运行的可治理交付链路。

当前只兑现 P0 已合入的能力。目录中存在页面或服务注册入口，不代表对应业务能力已经完成；P0 空态壳与 P1 规划在 [核心对象状态](#5-核心对象与阶段状态) 中逐项标注。

## 2. 产品结构

### 2.1 四层业务

| 业务层 | 用户看到什么 | 当前状态 |
| --- | --- | --- |
| **Work** | 日常工作入口、会话、任务、结果、工作区，以及位于 `/work/apps` 的 App Center | 身份、会话和工作区为 P0 真实能力；App Center 为 P0 注册壳与真实空态 |
| **Studio** | 构建 Agent、Workflow、App 与可复用能力的生产界面 | 能力目录与授权为 P0 真实能力；构建、发布与运行闭环属于 P1 |
| **Library** | 组织级知识、能力、模板与可复用资产的共享层 | 能力目录为 P0 真实能力；Knowledge、FileSpace 等为 P1 规划 |
| **Admin** | 组织、Team、成员、模型、配额、审计、用量与成本归属 | P0 真实能力 |

Library 是 Work 与 Studio 共用的业务层，不单独设置外部门户。四层业务是产品信息架构，不是技术部署分层。

### 2.2 三个外部门户与三个客户端

| 外部门户 | 主要职责 | 对应业务层 |
| --- | --- | --- |
| **Work** | 用户完成工作、进入工作区、使用与发现 App | Work + Library |
| **Studio** | 创建和发布 Agent、Workflow、App 及能力资产 | Studio + Library |
| **Admin** | 管理租户、权限、安全、模型、配额与审计 | Admin |

| 客户端 | 定位 | 当前状态 |
| --- | --- | --- |
| **Cloud Web** | 权威客户端与统一治理入口 | P0 已有，入口为 `apps/console` |
| **Desktop** | 云侧治理下的本地工作与开发能力 | P0 已有 Companion，代码在 `apps/desktop` |
| **Mobile** | 移动工作入口与设备协同 | P1 规划，与 Device/Sync 一并建设 |

Cloud Web 始终是身份、授权、审计与配置的权威端。Desktop 与 Mobile 不复制租户治理真相。

## 3. 架构总览

下列分层描述代码与运行职责，不是用户导航，也不是“平面即产品入口”。

```text
┌──────────────────────────────────────────────────────────────────────┐
│ 接入层    Console / API / Gateway                                     │
│           用户请求、API 门面、路由与边缘鉴权                            │
├──────────────────────────────────────────────────────────────────────┤
│ 控制面    control-plane                                               │
│           认证、租户、配额、审计、能力目录、策略与授权                  │
├──────────────────────────────────────────────────────────────────────┤
│ 能力中心  skill / mcp / prompt / app / eval / experiment / memory     │
│           可发布、可评测、可授权、可审计的能力资产                      │
├──────────────────────────────────────────────────────────────────────┤
│ 执行面    workspace runtime / harness / agent-workforce               │
│           隔离工作区、工具循环、任务执行与员工运行                      │
├──────────────────────────────────────────────────────────────────────┤
│ 编排面    workflow-engine / LoopForge                                 │
│           持久化流程、事件、定时、人工节点与补偿                        │
├──────────────────────────────────────────────────────────────────────┤
│ 质量面    AgentLoop                                                   │
│           Trace、评测、实验、回放、质量与发布门禁                        │
├──────────────────────────────────────────────────────────────────────┤
│ 基础设施  PostgreSQL / Redis / NATS / S3 / KMS / Observability         │
└──────────────────────────────────────────────────────────────────────┘
```

- 控制面是身份、租户和治理策略的事实源；执行面不自行扩大授权。
- 能力中心负责内容与生命周期，控制面保存授权与策略真相。
- P0 已有部分服务和注册壳并存；具体可用性以核心对象状态表为准。

## 4. 多租户与安全边界

| 边界 | 约定 |
| --- | --- |
| **Tenant** | `org_id` 即 Tenant，沿用 `orgs.id`，不引入第二套 `tenant_id` 命名 |
| **数据库隔离** | PostgreSQL + `ENABLE`/`FORCE ROW LEVEL SECURITY`；请求角色无 `BYPASSRLS`，平台角色仅用于迁移与受控后台任务 |
| **Team** | Team 是授权域，不是第二层 RLS 边界；使用 ACL + `(team_id, org_id)` 复合外键防止跨租户引用 |
| **租户角色** | `org_admin`、`team_admin`、`builder`、`operator`、`viewer`、`auditor` 六种角色 |
| **资源授权** | 角色权限之外，使用 Capability/CapabilityGrant 等资源级 ACL 表达具体可查看、可使用、可运行的对象 |
| **工作区权益** | `WorkspaceEntitlement` 约束工作区创建与启动；权益撤销后保留历史，但不再允许启动或新建个人工作区 |
| **审计与成本** | 审计、用量、配额和团队/租户成本归属由控制面记录；审计写入走 append-only 路径 |

P0 安全基线还包括：

- 会话保存在服务端；客户端不持有可扩权的租户上下文。
- 生产环境拒绝内置默认 secret，`MODEL_SECRET_KEY` 必须显式注入且至少 32 字符。
- memory 用户门面只信任 session，不接受客户端自报的租户身份头。
- 应用仓储显式按 `org_id` 查询，RLS 作为兜底防线，而不是唯一防线。
- 跨租户与越权访问返回不泄露资源存在性的错误，并记录审计。

## 5. 核心对象与阶段状态

状态口径：

- **P0 真实**：已有真实数据模型、API/服务路径和可验证运行逻辑。
- **P0 壳**：只有注册入口、页面骨架或真实空态，不代表业务闭环已完成。
- **P1 规划**：尚未交付，只进入路线图，不在 P0 中承诺。

| 对象 | 事实源 | 状态 |
| --- | --- | --- |
| 身份 / 组织 / Team / Session / SCIM | `apps/control-plane` + PostgreSQL 身份表 | **P0 真实** |
| 模型中心 | provider/model/model policy 表 + 控制面模型策略解析 | **P0 真实** |
| 能力目录与授权 | `capabilities` / `capability_versions` / `capability_grants` | **P0 真实** |
| 工作区与工作区权益 | `workspaces` / `workspace_entitlements` + 工作区运行链路 | **P0 真实** |
| 审计 / 用量 / 配额 / 成本归属 | 控制面 PostgreSQL 与治理服务 | **P0 真实** |
| RLS / CI / 部署门禁 | 数据库漂移门禁、CI、Helm/部署配置校验 | **P0 真实** |
| App Center | `/work/apps` + `services/app-center` | **P0 壳 / 真实空态** |
| 数字员工 | 注册入口与空态页面 | **P0 壳 / 真实空态** |
| 数字军团 | 注册入口与空态页面 | **P0 壳 / 真实空态** |
| MCP Connection / Tool | 注册入口与空态页面 | **P0 壳 / 真实空态** |
| FileSpace | 注册入口与空态页面 | **P0 壳 / 真实空态** |
| App Deployment / Runtime | 注册入口与空态页面 | **P0 壳 / 真实空态** |
| Knowledge | 待实现 | **P1 规划** |
| Agent / Employee | 待实现 | **P1 规划** |
| Workflow | 待实现 | **P1 规划** |
| App Release / Deployment（shared/dedicated Pod） | 待实现 | **P1 规划** |
| FileSpace / CloudFile | 待实现 | **P1 规划** |
| Device / Sync | 待实现 | **P1 规划** |
| Legion 首场景 | 待实现 | **P1 规划** |

P0 壳只表示对象可以注册、页面可以进入并展示真实空态；不表示可以创建数字员工、运行数字军团、接入 MCP 工具、存储文件或部署应用。

## 6. 双模部署

同一份代码、同一个 Helm Chart `deploy/helm/opendream-cloud`，通过两套 values profile 交付：

| 模式 | 默认用途 | 边界 |
| --- | --- | --- |
| **shared** | 标准云服务，默认逻辑多租户 | 单实例承载多个 `org_id`，依赖 PostgreSQL FORCE RLS、控制面授权与会话隔离 |
| **dedicated** | 大客户独立实例 | 独立 Helm release 与租户边界；可按合同独立数据库、对象存储、密钥和网络资源 |

shared 与 dedicated 不维护代码分支，也不维护两份领域模型。差异只进入部署 values、容量、密钥和基础设施参数。双模部署是交付模型，不等于当前已经达到生产级运维标准。

## 7. 快速开始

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
| Cloud Web 控制台 | `http://localhost:3000` | 本地使用 dev-login，任意邮箱仅用于开发 |
| control-plane API | `http://localhost:4000` | `/healthz`、`/api/v1/*` |
| 工作区网关 | `http://localhost:8080` | 本地 `w-<id>.localhost:8080` |
| PostgreSQL | `localhost:55432` | 本地开发数据库 |

本地 compose 内包含仅用于开发的默认 secret，禁止用于 staging 或生产。完整说明见 [本地部署文档](docs/05-delivery/LOCAL-DEPLOYMENT.md) 与 [deploy/local/README.md](deploy/local/README.md)。

## 8. 仓库结构

```text
apps/console              Cloud Web 控制台
apps/control-plane        控制面 API、身份、租户、授权、配额、审计
apps/desktop              Desktop Companion
services/*                能力、执行、编排、质量与基础设施服务
packages/shared           共享运行时与权限定义
packages/schema           协议与数据 schema
packages/contracts        跨服务契约
deploy/local              本地 Docker Compose
deploy/helm               同 Chart 的 shared/dedicated 部署基线
deploy/gateway            API/工作区网关配置
docs/02-architecture      架构、数据模型、OpenAPI、安全与 ADR
docs/05-delivery         部署、测试、验收与运维
scripts/*                 dev、构建、验证与门禁脚本
tests/*                   跨模块与租户隔离测试
```

`services/*` 中存在 P0 真实服务、注册壳和 P1 预留目录。目录存在或容器可启动，不自动等于对应产品对象已完成。

## 9. 里程碑与路线

已合入：

| 里程碑 | 结果 |
| --- | --- |
| **M1** | 控制面 PostgreSQL、FORCE RLS、Team 与能力目录基础建模 |
| **M2** | 企业身份与授权、组织/Team、Session、SCIM、六角色 |
| **M2.5** | Console 契约、Team ACL 与成本归属 |
| **M3** | 能力目录、CapabilityGrant、模型策略与用量归属 |
| **M4a** | WorkspaceEntitlement 与工作区创建/启动门禁 |

规划中：

| 里程碑 | 状态 |
| --- | --- |
| **M4b1** | 规划 |
| **M4b2** | 规划 |
| **M4c** | 规划 |
| **M4d** | 规划 |
| **M5** | 规划 |
| **M6** | 规划 |
| **M7** | 规划 |

P1 首个业务闭环目标为企业知识运营数字军团；P2/P3 再扩展行业与规模场景。未合入的里程碑不以“已完成”口吻出现在产品介绍中，具体验收范围以对应 milestone 与 ADR 为准。

## 10. 文档索引

| 主题 | 文档 |
| --- | --- |
| 总体架构与关键数据流 | [docs/02-architecture/ARCHITECTURE.md](docs/02-architecture/ARCHITECTURE.md) |
| 数据模型、租户键与 RLS | [docs/02-architecture/DATA-MODEL.md](docs/02-architecture/DATA-MODEL.md) |
| API 契约 | [docs/02-architecture/openapi.yaml](docs/02-architecture/openapi.yaml) |
| 安全模型 | [docs/02-architecture/SECURITY.md](docs/02-architecture/SECURITY.md) |
| 架构决策记录 | [docs/02-architecture/adr/README.md](docs/02-architecture/adr/README.md) |
| P0 已知缺口 | [apps/control-plane/KNOWN_GAPS.md](apps/control-plane/KNOWN_GAPS.md) |
| 本地部署与端口 | [docs/05-delivery/LOCAL-DEPLOYMENT.md](docs/05-delivery/LOCAL-DEPLOYMENT.md) |
| 测试与验收 | [docs/05-delivery/TEST-PLAN.md](docs/05-delivery/TEST-PLAN.md) · [docs/05-delivery/ACCEPTANCE.md](docs/05-delivery/ACCEPTANCE.md) |
| 产品与信息架构 | [docs/PRODUCT-GUIDE.md](docs/PRODUCT-GUIDE.md) · [docs/03-design/IA.md](docs/03-design/IA.md) |
| 全部文档 | [docs/README.md](docs/README.md) |

## 11. 安全、许可证与贡献

- 自研代码使用 [Apache-2.0](LICENSE)，第三方组件保留各自许可证；不改动 `LICENSE` 与 `NOTICE` 的既有授权声明。
- 安全漏洞与披露流程见 [SECURITY.md](SECURITY.md)。
- 贡献规范见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
- 文档与产品坚持阶段诚实原则：P0 壳标为空态壳，P1 能力标为规划，不伪造运行结果、可用能力或生产就绪度。
- OpenDream Cloud 不是 opencode 官方产品；LoopForge 为独立实现，与 Tencent/LoopForge 无隶属关系。
