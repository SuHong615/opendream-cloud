# OpenDream Cloud 产品指引（v3.1）

- 版本：v3.1
- 日期：2026-12-07
- 阶段：P0 Governed Platform Preview，非生产级
- 产品口径：本文件与根 [README](../README.md)、[信息架构](03-design/IA.md) 一致
- 能力口径：以当前 `main`、`docs/02-architecture/openapi.yaml`、验收证据和 [Known Gaps](../apps/control-plane/KNOWN_GAPS.md) 为准

> 页面存在、容器可启动、目录已预留，都不自动代表对应业务闭环已经交付。本文明确区分 P0 真实、P0 壳/真实空态、进行中和 P1 规划。

## 1. 产品是什么

OpenDream Cloud 是企业 AI 工作与开发平台。它把企业知识、模型、能力、MCP 工具、数字员工、Workflow、应用、数字军团和云端运行环境放进同一套身份、权限、审计和成本体系。

它解决四类问题：

1. **员工如何完成工作**：在 Work 中找到有权限的应用、员工或军团，发起 Task，查看 Run、Artifact、文件和审批。
2. **Builder 如何交付 AI 能力**：在 Studio 中构建、测试、评测、发布不可变 Release，并部署到 shared 或 dedicated Runtime。
3. **企业系统如何接入**：通过统一 MCP 网关连接文档库、OA、工单、CRM、数据库和现有 API，工具调用逐次授权与审计。
4. **管理员如何治理**：统一管理组织、Team、角色、权限、模型、工具、文件、运行环境、配额、审计与成本。

OpenDream Cloud 不是聊天框，也不是只服务开发者的单人 Agent 搭建器。它把“业务使用、构建交付、组织治理”分成三个外部门户，同时让 Cloud、Desktop、Mobile 围绕同一份云端事实协同。

## 2. 产品结构

### 2.1 四层业务

| 业务层 | 用户 | 主要职责 |
| --- | --- | --- |
| Work | 员工、业务使用者 | 使用应用/员工/军团，处理任务、结果、文件和审批 |
| Studio | Builder、交付团队 | 构建、测试、评测、发布、部署与回滚 |
| Library | 团队与组织 | 检索、复用和引用知识、模板、能力、模型、MCP 与已发布资产 |
| Admin | Team Admin、Org Admin、Operator、Auditor | 治理身份、权限、工具、文件、运行、审计和成本 |

Library 不是第四个外部门户，而是贯穿 Work、Studio、Admin 的共享资产层。

### 2.2 三个外部门户

```text
Work   —— 我要完成什么工作
Studio —— 我要构建和交付什么 AI 能力
Admin  —— 我要治理什么身份、权限、运行和风险
```

内部技术分层不是导航。AgentCore、Harness、LoopForge、AgentLoop、mcp-hub、operator 只描述实现职责，不能直接变成 20 个用户入口。

### 2.3 三种终端

| 终端 | 定位 | 权威边界 |
| --- | --- | --- |
| Cloud Web | 完整 Work、Studio 与 Admin | 云端是唯一业务权威 |
| Desktop | 本地文件、IDE/终端、设备能力、缓存与离线队列 | 不维护第二份租户配置和业务事实 |
| Mobile | 任务、审批、通知、轻应用、文件查看、军团看板 | P1 只做查看、审批、通知；完整离线写入放 P2 |

跨端同步使用设备注册、增量游标、幂等操作 ID 和冲突处理。权限撤销后，设备必须收到缓存清理指令。

## 3. 核心对象

| 对象 | 产品语义 | 唯一写入口 |
| --- | --- | --- |
| Org | 租户与数据隔离边界 | control-plane |
| Team | 人的组织与授权域 | control-plane |
| Workspace | Builder 的云端执行权益与工作区 | control-plane |
| Digital Employee | 可发布的数字员工 | control-plane |
| Workflow | 可发布、可运行、可治理的编排资产 | control-plane |
| Application | 员工使用、Builder 构建、Admin 治理的应用 | control-plane |
| Digital Legion | 场景级 AI 运营资源，显式绑定员工、工具、知识和应用 | control-plane |
| Release | 员工/Workflow/应用/军团统一使用的不可变发布物 | control-plane，只追加 |
| Deployment | shared 或 dedicated 的运行声明与状态 | control-plane 写，operator 执行并回写 |
| Task / Run / Artifact | 工作请求、执行实例和结果 | control-plane |
| MCP Connection / Tool / Policy | 企业系统连接、工具目录和调用策略 | control-plane；mcp-hub 只执行协议 |
| FileSpace / CloudFile | 文件空间与文件元数据 | control-plane；对象存储保存内容 |
| Device / SyncSession | 跨端设备与同步状态 | control-plane |

### 3.1 四条硬约束

- **Team 是人的授权域；Digital Legion 是 AI 运营资源**。Legion 没有成员树和角色体系，所有关系都进入显式 `legion_bindings`。
- **Pod 不是产品对象**。用户管理 Deployment；Pod 只是 `deployment.mode=dedicated` 的实现投影。
- **Release 不可变**。暂停阻止新 Run，回滚切换旧 Release，热修创建新 Release；历史 Run、Artifact 和审计不删除。
- **MCP 工具默认拒绝**。决策链是 org policy → tool policy → grant；客户端自报的 `x-oc-*` 身份头不可信。

## 4. 主业务链

```text
业务场景
→ Digital Employee / Workflow / Application / Digital Legion
→ 测试与评测
→ 不可变 Release
→ shared / dedicated Deployment
→ Task → Run → Artifact
→ Work 使用、Library 复用、Admin 治理
→ Cloud / Desktop / Mobile 连续协作
```

### 4.1 员工使用

1. 进入 Work，看到有权限的应用、员工、军团和待办；
2. 无权限时申请权益，不出现可点击的假入口；
3. 发起 Task 时固定当前 Release、Team、授权上下文和输入；
4. 离开页面后任务继续，Run 状态与审批通过通知和任务中心恢复；
5. 成功生成 Artifact/CloudFile；失败保留原因、Run 历史和重试入口。

### 4.2 Builder 交付

1. 在 Studio 创建员工、Workflow、应用或军团项目；
2. 绑定模型策略、知识、MCP 工具、文件空间和输入输出契约；
3. 运行测试与评测，未通过门禁不能发布；
4. 创建 Release draft，通过 publish 形成不可变 Release；
5. 选择 shared/dedicated Runtime Profile 创建 Deployment；
6. 使用状态、事件、成本与审计查看运行，必要时停止、回滚或安全删除。

### 4.3 管理员治理

1. 接入企业 IdP、域名、SCIM/JIT 和 Team；
2. 配置角色、ACL、资源 grant、权益和配额；
3. 接入模型、能力与 MCP，配置策略、审批点和凭证；
4. 管理 Runtime、FileSpace、留存、扫描和配额；
5. 通过审计和成本查看谁在何时用什么版本做了什么，发现越权与异常。

### 4.4 数字军团首个场景

P1 的首个纵向闭环固定为 **企业知识运营数字军团**：

```text
知识接入 → 数字员工 → Workflow → 知识应用 → Release
→ shared + dedicated Deployment → 员工发起 Task
→ MCP 工具调用 → Artifact/CloudFile → 手机审批
→ 审计、成本、暂停与回滚
```

军团的成员、工具、知识和应用必须逐项显式绑定到已发布 Release，不能根据 Team 成员关系自动推断工具权限。

## 5. 应用中心、Release、Deployment 与文件

### 5.1 应用中心

- 使用面：`/work/apps`；
- 构建面：`/studio/apps`；
- 治理面：Admin；
- 旧 `/apps` 按权限重定向，不保留两套产品入口；
- 应用可见性支持 private/team/org，对外分享后续另行定义；
- 权限拆分：`app.read/use/create/manage/publish/deploy` 与 `app.deployment.read/manage`；
- `app.publish` 只发布 Release，`app.deploy` 只创建/重建 Deployment，状态、停止、回滚和删除归 `app.deployment.read/manage`。

### 5.2 Release

```text
draft → building → testing → evaluated → published → deprecated
```

发布后的内容哈希、模型、知识、工具、权限、评测和依赖版本不可修改。发布后进入 Work 的必须是已授权且当前有效的 Release。

### 5.3 Deployment

```text
queued → provisioning → deploying → running
                              ├→ degraded
                              ├→ stopped
                              ├→ failed
                              └→ deleted
```

- shared：请求级隔离，适合标准云服务；
- dedicated：独立 Pod、PVC、NetworkPolicy、ResourceQuota，适合独立运行要求；
- 两者共用 Deployment 契约，只差 Runtime Profile；
- UI 不提供裸 Pod CRUD，不把 Kubernetes 对象当成产品对象；
- 删除与销毁必须有二次确认、留存策略和审计。

### 5.4 FileSpace

- 文件空间覆盖个人、Team、项目、应用和 Deployment 范围；
- RLS 到 org，空间内部用 ACL 与归属隔离；
- P0 只做空间注册壳与只读列表；
- P1 做上传、版本、扫描、共享与授权读取；
- 删除 Deployment 时按 retention 保留、快照或销毁；
- 对象存储只保存内容，元数据和授权以 control-plane 为准。

## 6. MCP 与企业系统

目标是做企业级 MCP 网关，而不是只做工具目录：

- Connection：凭证、网络、健康、归属和版本；
- Tool：从连接同步的工具定义、输入输出 schema 与风险标签；
- Policy：组织策略、工具策略、审批和限流；
- Grant：到 Team/User 的有效授权；
- Invocation：运行期逐次鉴权、参数校验、票据、审计和成本；
- mcp-hub：只做协议适配、连接与执行，不拥有策略事实。

工具默认拒绝。高风险写操作必须审批；跨租户访问返回 404；同租户越权返回 403 并记录 `authz.denied`。

## 7. 当前能力与阶段状态

### 7.1 P0 真实

- 身份、会话、组织切换、六角色、Team ACL；
- `org_id`/`team_id` 与 PostgreSQL FORCE RLS；
- 能力目录、授权主体、模型策略、成本归属；
- Workspace entitlement、创建/启动 gate、配额和审计；
- 部署配置门禁、生产密钥护栏和 CI workspace typecheck；
- 基础审计与用量/成本。

### 7.2 P0 壳与真实空态

- App Center；
- Digital Employee；
- Digital Legion；
- MCP Connection/Tool；
- FileSpace 只读列表；
- Deployment/Runtime 列表。

壳页面必须调用真实 API，返回真实空集合或未实现状态；不得用全局 mock、示例业务数据或假 running 填充。

### 7.3 尚未交付的主链

- App/Release/Deployment 完整控制面契约与安全执行；
- operator 的 dedicated Pod 真实执行；
- MCP 全链路与写工具审批；
- FileSpace 上传、版本、扫描与共享；
- v3.1 Work/Studio/Library/Admin UI；
- Mobile/Desktop 完整协同与离线写入。

具体里程碑和依赖以根 README 的路线图和当前 PR/验收证据为准。

## 8. 安全与治理边界

- shared 模式依赖 PostgreSQL FORCE RLS、控制面授权和会话隔离；
- dedicated 模式使用独立 namespace、Pod、PVC、NetworkPolicy、ResourceQuota；
- 生产必须显式注入 `SESSION_SECRET`、`APIKEY_PEPPER`、`TICKET_SECRET`、`MODEL_SECRET_KEY`、`MEMORY_API_KEY`，不得使用开发默认值；
- 内部服务身份使用签名票据或受信身份网关，客户端入站 `x-oc-*` 头必须剥离；
- 管理员和 auditor 也受审计约束；
- Mock 仅用于测试或显式开发模式，生产 fail closed。

## 9. 双模部署

同一份代码、同一个 Helm Chart，通过两套 values profile 交付：

| 模式 | 用途 | 差异 |
| --- | --- | --- |
| shared | 标准云服务 | 多租户共用控制面与数据面，依赖 RLS 与授权隔离 |
| dedicated | 大客户独立实例 | 独立 Helm release、数据库、对象存储、密钥和网络可按合同隔离 |

shared/dedicated 不维护两份代码或两份领域模型。双模部署是交付形态，不等于当前已达到生产级高可用和合规认证。

## 10. 关键指标

产品指标必须从真实 Task/Run/Artifact 和审计计算：

- 首个有用任务完成时间；
- 应用/员工/军团的成功率、失败率、人工接管率；
- Builder 从创建到首个发布 Release 的时间；
- Deployment 可用率、MTTR、回滚时间；
- MCP 工具调用成功率、拒绝率、审批等待时间；
- 每 Task/Run 的成本与单位产出成本；
- 跨团队越权尝试、阻断与审计覆盖；
- 桌面/移动审批的及时率和冲突率。

不以页面数、Agent 数、模型接入数或 Demo 次数替代业务结果。

## 11. P1 已确认业务决策

2026-12-07 owner 已确认以下 P1 业务范围：

| 决策 | 确认结果 | 执行含义 |
|---|---|---|
| 首个真实 MCP 系统 | 文档库 | P1 先接检索、读取类只读工具；写入类工具走逐次授权与审批后再开放 |
| 应用构建深度 | Agent App + Workflow App | Studio P1 只交付两类可治理应用；低代码/全代码构建放 P3 |
| Desktop/Mobile P1 边界 | 查看、审批、通知、轻应用 | 完整离线写入放 P2，Cloud 始终是唯一权威 |
| 试点 region 与数据驻留 | 上海 | 对象存储、备份与运行面同境，跨 region 不进入 P1 |
| Workspace 与 Dedicated Pod 权益 | 分层套餐 | 基础层含 Workspace；高阶层叠加 Dedicated Pod 配额与运行保障 |

这些决定不改变对象契约，但必须进入 M4b/M4c/M4d 的实现与验收；v3 UI 仍需在相关契约冻结后启动。

桌面端 P1 交付口径：只做查看、审批、通知、轻应用，完整离线写入在 P2。Windows x64（NSIS）与 macOS x64/arm64（DMG/ZIP）当前仅通过 GitHub Actions 产出 `unsigned-dev` 构建，未做签名/公证、无自动更新、无 GitHub Release 或公开静态下载，详见[桌面端发行说明](05-delivery/DESKTOP-DISTRIBUTION.md)。

## 12. 快速开始与文档

本机与部署步骤见根 [README](../README.md) 和 [本地部署](05-delivery/LOCAL-DEPLOYMENT.md)。产品文档先读：

1. [信息架构 v3.1](03-design/IA.md)
2. [UX 设计 v3.1](03-design/UX-DESIGN.md)
3. [总体架构](02-architecture/ARCHITECTURE.md)
4. [安全模型](02-architecture/SECURITY.md)
5. [Known Gaps](../apps/control-plane/KNOWN_GAPS.md)
