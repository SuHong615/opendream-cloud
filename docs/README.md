# OpenDream Cloud 文档索引

> 当前阶段：**P0 Governed Platform Preview（非生产级）**。
> 产品口径以根 [README](../README.md) 的产品设计 v3.1 部分为准，能力口径以代码、验收证据与 [Known Gaps](../apps/control-plane/KNOWN_GAPS.md) 为准。

## 1. 先读这些

- [OpenDream Cloud README](../README.md)：产品定位、Work / Studio / Library / Admin、核心对象、阶段边界、路线图与快速开始
- [总体架构](02-architecture/ARCHITECTURE.md)：控制面/数据面、关键数据流、容量与失败模式
- [数据模型](02-architecture/DATA-MODEL.md)：租户键、RLS、Team、角色与核心对象
- [API 契约](02-architecture/openapi.yaml)：控制面公开 API
- [安全模型](02-architecture/SECURITY.md)：身份、隔离、密钥、服务信任与审计边界
- [P0 已知缺口](../apps/control-plane/KNOWN_GAPS.md)：阶段偏差、降级与后续项

## 2. 产品架构 v3.1

当前产品模型是“四层业务 + 三种终端 + 三个外部门户”：

- 业务层：Work / Studio / Library / Admin；
- 终端：Cloud Web / Desktop / Mobile；
- 外部门户：Work / Studio / Admin；
- 主链：Employee / Workflow / Application / Legion → 不可变 Release → Deployment → Task / Run / Artifact；
- Pod 不是产品对象，只是 dedicated Deployment 的实现投影；
- Team 是人的授权域，Digital Legion 是显式绑定的 AI 运营资源；
- MCP Connection / Tool / Policy 由 control-plane 治理，mcp-hub 只执行协议与连接。

先读根 README 的以下章节：

1. `v3.1 核心对象`：对象语义、唯一写入口与硬约束；
2. `应用中心、部署与文件`：App Center、Release/Deployment、FileSpace；
3. `当前能力与阶段状态`：P0 真实、P0 壳、进行中与 P1 规划；
4. `路线图`：M4b1/M4b2a/M4b2b/M4c/M4d/M5/M6/M7 的依赖顺序。

补充设计与 UX 文档：

- [产品指引](PRODUCT-GUIDE.md)
- [信息架构](03-design/IA.md)
- [产品设计](03-design/PRODUCT-DESIGN.md)
- [UX 设计](03-design/UX-DESIGN.md)
- [设计系统](03-design/DESIGN-SYSTEM.md)

## 3. 架构与安全

- [架构决策记录 ADR](02-architecture/adr/README.md)
- [控制面实现说明](02-architecture/services/CONTROL-PLANE-IMPLEMENTATION.md)
- [工作流设计](02-architecture/services/WORKFLOW.md)
- [部署架构](02-architecture/deploy/DEPLOYMENT.md)
- [AI 网关](02-architecture/deploy/AI-GATEWAY.md)
- [双引擎](02-architecture/DUAL-ENGINE.md)
- [PostgreSQL 迁移](02-architecture/POSTGRES-MIGRATION.md)

## 4. 交付、测试与运维

- [本地部署](05-delivery/LOCAL-DEPLOYMENT.md)
- [桌面端发行说明（Windows / macOS，unsigned-dev）](05-delivery/DESKTOP-DISTRIBUTION.md)
- [测试方案](05-delivery/TEST-PLAN.md)
- [验收清单](05-delivery/ACCEPTANCE.md)
- [运行手册](05-delivery/RUNBOOK.md)
- [G6/G7 检查清单](05-delivery/G6-G7-CHECKLIST.md)
- [交付证据](05-delivery)

质量门禁至少包含：

- `bun run test:all` 与 workspace typecheck；
- PostgreSQL 真库 RLS / 跨租户 / Team ACL 断言；
- GitHub CI run；
- `bun run lint`、`bun run check:license`、部署配置校验；
- 候选 commit SHA、API/DB 断言、OpenAPI/路由快照与失败注入证据。

## 5. 研究、评审与历史资料

以下目录保留项目演进过程，可能包含已失效的产品叙事或阶段结论。它们不是当前产品导航，也不能替代根 README、架构文档与 Known Gaps：

- [架构研究](02-architecture/research)
- [评审记录](04-reviews)
- [早期项目计划](00-program)
- [商业与研究材料](01-research)

## 6. 文档维护规则

1. 当前能力只写 P0 真实、P0 壳 / 真实空态、进行中、P1 规划四种状态。
2. 技术分层只用于说明内部职责，不作为用户导航。
3. M2.5 代码合入不等于产品验收通过；Workspace entitlement 合入不等于真实 Pod 已交付。
4. 不在 README 中把 Mock、假 running、假 Pod、页面可打开或容器可启动写成已完成能力。
5. 代码、契约、部署方式或产品阶段变化时，同步根 README、架构、OpenAPI 与 Known Gaps。
