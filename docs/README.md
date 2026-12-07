# OpenDream Cloud 文档索引

> 当前阶段：**P0 Governed Platform Preview（非生产级）**。
> 产品定位与阶段边界见 [根 README](../README.md)；未完成能力见 [Known Gaps](../apps/control-plane/KNOWN_GAPS.md)。

## 1. 先读这些

- [OpenDream Cloud README](../README.md)：产品结构、架构总览、快速开始与路线图
- [总体架构](02-architecture/ARCHITECTURE.md)：分层职责、关键数据流、容量与失败模式
- [数据模型](02-architecture/DATA-MODEL.md)：租户键、RLS、Team、角色与核心对象
- [API 契约](02-architecture/openapi.yaml)：控制面公开 API
- [安全模型](02-architecture/SECURITY.md)：身份、隔离、密钥与审计边界
- [P0 已知缺口](../apps/control-plane/KNOWN_GAPS.md)：阶段偏差、降级与后续项

## 2. 架构与安全

- [架构决策记录 ADR](02-architecture/adr/README.md)
- [控制面实现说明](02-architecture/services/CONTROL-PLANE-IMPLEMENTATION.md)
- [工作流设计](02-architecture/services/WORKFLOW.md)
- [部署架构](02-architecture/deploy/DEPLOYMENT.md)
- [AI 网关](02-architecture/deploy/AI-GATEWAY.md)
- [双引擎](02-architecture/DUAL-ENGINE.md)
- [PostgreSQL 迁移](02-architecture/POSTGRES-MIGRATION.md)

## 3. 产品与体验设计

- [产品指引](PRODUCT-GUIDE.md)
- [信息架构](03-design/IA.md)
- [产品设计](03-design/PRODUCT-DESIGN.md)
- [UX 设计](03-design/UX-DESIGN.md)
- [设计系统](03-design/DESIGN-SYSTEM.md)

## 4. 交付、测试与运维

- [本地部署](05-delivery/LOCAL-DEPLOYMENT.md)
- [测试方案](05-delivery/TEST-PLAN.md)
- [验收清单](05-delivery/ACCEPTANCE.md)
- [运行手册](05-delivery/RUNBOOK.md)
- [G6/G7 检查清单](05-delivery/G6-G7-CHECKLIST.md)
- [交付证据](05-delivery)

## 5. 研究、评审与历史资料

以下目录保留项目演进过程，可能包含已失效的产品叙事或阶段结论。它们不是当前产品导航，也不能替代根 README、架构文档与 Known Gaps。

- [架构研究](02-architecture/research)
- [评审记录](04-reviews)
- [早期项目计划](00-program)
- [商业与研究材料](01-research)

## 6. 文档维护规则

1. 当前能力只写 P0 真实、P0 空态壳、P1 规划三种状态。
2. 技术分层只用于说明内部职责，不作为用户导航。
3. 代码、契约、部署方式发生变化时，同步根 README、架构、OpenAPI 与 Known Gaps。
4. 不以页面存在或容器可启动推断业务能力已完成。
