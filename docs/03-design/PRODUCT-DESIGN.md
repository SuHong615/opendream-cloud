# OpenDream Cloud 产品设计（v3.1）

- 版本：v3.1
- 日期：2026-12-07
- 状态：架构已确认并冻结；P1 业务决策已于 2026-12-07 由 owner 确认
- 替代：本稿取代旧“4+1+1 平面”产品设计
- 关联：[根 README](../../README.md) · [产品指引](../PRODUCT-GUIDE.md) · [信息架构](IA.md) · [UX 设计](UX-DESIGN.md)

## 1. 产品定义

OpenDream Cloud 是企业 AI 工作与开发平台。它让企业把知识、模型、MCP 工具、数字员工、Workflow、应用与数字军团组织成可发布、可运行、可治理、可计量的 AI 能力网络。

三类核心用户：

- 员工：使用有权限的应用、员工和军团完成工作；
- Builder：构建、测试、评测、发布和部署 AI 能力；
- 管理员：治理身份、权限、工具、文件、运行和成本。

四层业务：Work / Studio / Library / Admin。
三个外部门户：Work / Studio / Admin。
三种终端：Cloud Web / Desktop / Mobile。
Cloud 是唯一权威状态源，Library 是共享资产层而不是第四门户。

## 2. 产品原则

1. **业务目标优先于技术分层**：内部模块不进入一级导航。
2. **唯一权威**：每个资源只有一个写入口；投影层不能成为第二份事实。
3. **默认安全**：工具默认拒绝，跨租户 404，同租户越权 403 并审计。
4. **显式授权**：Team 是人的授权域；Legion 资源必须显式绑定，不能推断工具权限。
5. **不可变发布**：发布后的 Release 不修改；回滚切旧版本，热修发新版本。
6. **真实执行**：壳、空态和未交付能力必须明确标识，不用 mock 或假运行代替。
7. **跨端一致**：桌面和移动使用云端身份、权限、对象和同步游标。

## 3. 核心对象

### 3.1 身份与治理

```text
Org
→ Membership
→ Team
→ Role / Team ACL / Resource Grant
→ WorkspaceEntitlement / AppEntitlement
```

- Org 是租户和 RLS 边界；
- Team 是人的组织与授权域；
- Workspace 是 Builder 执行权益，不是全员默认工作区；
- AppEntitlement 控制应用使用和生产运行权益。

### 3.2 构建与发布

```text
Project
→ DigitalEmployee / Workflow / Application / DigitalLegion
→ Draft
→ Test / Evaluation
→ Release
```

Release 统一用于员工、Workflow、应用和军团：

```text
draft → building → testing → evaluated → published → deprecated
```

发布后不可修改。manifest 固定模型、知识、工具、权限、评测、依赖和内容哈希。

### 3.3 运行与服务

```text
Release
→ Deployment(mode=shared|dedicated, runtime_profile_id)
→ Task
→ Run
→ Artifact
```

Deployment 状态：

```text
queued → provisioning → deploying → running
                              ├→ degraded
                              ├→ stopped
                              ├→ failed
                              └→ deleted
```

Pod 不是产品对象，只是 dedicated Deployment 的实现投影。用户不直接管理 Pod。

### 3.4 集成与文件

```text
MCPConnection → MCPTool → ToolPolicy → ToolGrant → ToolInvocation
FileSpace → CloudFile → FileVersion
Device → SyncSession
```

MCP 的 Connection/Tool/Policy/Grant 事实在 control-plane，mcp-hub 只执行协议和连接。对象存储只保存文件内容，文件元数据与授权在 control-plane。

### 3.5 Digital Legion

Digital Legion 是场景级 AI 运营资源，不是组织：

```text
DigitalLegion
→ LegionBinding(employee|workflow|application|knowledge|tool)
→ Legion Release
→ Run / Handoff / Approval
```

Legion 不得拥有成员树或角色表。每个绑定引用已发布 Release 或有效 ToolGrant；不能根据 Team 成员关系推断工具权限。

## 4. 权限模型

### 4.1 六角色

| 角色 | 目标 | 默认限制 |
| --- | --- | --- |
| viewer | 使用授权应用、发起任务、查看结果 | 不发布、不部署、不管理连接 |
| builder | 构建员工/应用/Workflow/军团 | 发布与部署受 Team grant 和审批约束 |
| operator | 运行处置与异常接管 | 不默认读取工作内容 |
| team_admin | 本团队成员、资源、权益审批 | 不越过 org 安全策略 |
| org_admin | 全租户治理 | 仍受审计与合规约束 |
| auditor | 元数据、审计、成本只读 | 不返回敏感内容 |

### 4.2 权限键

```text
work.task.read/create/run/cancel
work.artifact.read/share

app.read/use/create/manage/publish/deploy
app.deployment.read/manage
app.entitlement.read/apply/approve/revoke

employee.read/manage/publish/operate
legion.read/manage/publish/operate

mcp.connection.read/manage
mcp.tool.read/use/approve

file.read/write/share/manage
runtime.read/manage
workspace.entitlement.read/apply/approve/revoke
device.register/manage
device.sync
knowledge.read/manage
```

语义固定：

- `app.publish` 只创建/发布 Release；
- `app.deploy` 只创建/重建 Deployment；
- `app.deployment.read/manage` 读取状态/事件，以及停止、回滚、删除；
- RuntimeProfile 读使用 `app.deployment.read`，写使用 `app.deployment.manage`。

跨租户访问返回 404；同租户跨团队无权返回 403，并写 `authz.denied`。

## 5. 关键用户旅程

### 5.1 员工完成任务

```text
Work → 应用/员工/军团 → 校验权限、权益和配额
→ 创建 Task → Run → 审批/结果 → Artifact/文件
```

用户离开页面后任务继续。失败保留历史与原因；无权限显示申请路径；未发布资产不可见。

### 5.2 Builder 交付

```text
Studio → 构建对象 → 测试/评测 → Release draft
→ publish → Deployment → 运行/回滚/停止
```

没有通过评测门禁不能发布；生产部署必须校验 entitlement、runtime profile 和配额。

### 5.3 管理员治理 MCP

```text
Connection → Tool 同步 → Policy → Grant
→ 运行期逐次鉴权 → 审批 → 审计与成本
```

工具默认拒绝，写操作按风险配置审批，mcp-hub 不持有授权真相。

### 5.4 跨端审批

```text
Cloud 发起审批 → Mobile 查看最小上下文
→ 通过/拒绝/补充 → Cloud 更新权威状态
→ Desktop/Mobile 按游标同步 → 撤权时清理缓存
```

P1 只做查看、审批、通知和轻应用；完整离线写入放 P2。

## 6. 应用中心与文件

### 6.1 App Center

- 使用：`/work/apps`；
- 构建：`/studio/apps`；
- 治理：Admin；
- 旧 `/apps` 按权限重定向；
- 发布 Release 与部署 Deployment 是两个动作；
- 未发布应用不能出现在 Work。

### 6.2 FileSpace

- 范围：personal/team/project/app/pod；
- P0 只做空间注册壳与只读列表；
- P1 做上传、版本、扫描、共享和授权读取；
- RLS 到 org，空间内用 ACL 与 filespace 归属；
- Deployment 删除按 retention 保留、快照或销毁。

## 7. 安全基线

- PostgreSQL FORCE RLS 覆盖租户表；
- 控制面是身份、授权、策略和发布状态的唯一权威；
- 生产拒绝默认 secret，强制显式注入密钥；
- 客户端入站 `x-oc-*` 身份头剥离，内部身份后期票据化；
- 工具调用默认拒绝并逐次审计；
- Mock 只在测试或显式开发模式可用，生产 fail closed；
- 跨租户不可证明安全的路径不能上线。

## 8. 阶段边界

### P0 真实

身份、六角色、组织切换、Team ACL、`team_id`、RLS、CI/部署门禁、Workspace entitlement 与工作区生命周期、模型、能力、审计和成本。

### P0 壳

App Center、Employee、Legion、MCP、FileSpace 只读、Deployment/Runtime 列表；真实 API、真实空态，无 mock。

### P1

企业知识运营数字军团纵向闭环，包括 App/Release/Deployment、MCP、FileSpace、跨端审批和 dedicated runtime。

2026-12-07 owner 已确认 P1 业务范围：

- **首个真实 MCP 系统**：文档库；先接检索、读取类只读工具，写入类工具走逐次授权与审批后再开放；
- **应用构建深度**：只做 Agent App 与 Workflow App，低代码/全代码构建放 P3；
- **Desktop/Mobile 边界**：只做查看、审批、通知和轻应用，完整离线写入放 P2；
- **试点与数据驻留**：主 region 固定上海，对象存储、备份与运行面同境；
- **权益打包**：采用分层套餐，基础层含 Workspace，高阶层叠加 Dedicated Pod 配额与运行保障。

### P2/P3

P2：完整离线写入与更多设备/场景；P3：低代码/全代码构建和生态扩展。

## 9. 成功指标

- 首个有效 Task 完成时间与成功率；
- Builder 到首个 published Release 的时间；
- Deployment 可用率、MTTR、回滚时间；
- MCP 调用成功率、拒绝率、审批等待时间；
- 每 Task/Run 成本与单位产出成本；
- 人工接管率、越权阻断率、审计覆盖率；
- 跨端审批及时率与冲突率。

不把页面数、Agent 数、模型接入数或 Demo 数当作成功指标。

## 10. P1 已确认业务决策

| 决策 | 2026-12-07 owner 确认结果 | 阶段约束 |
|---|---|---|
| 首个真实 MCP 系统 | 文档库；先接检索、读取类只读工具 | 写入类工具后续逐次授权与审批；进入 M4c 验收 |
| P1 应用构建深度 | Agent App + Workflow App | 低代码/全代码构建放 P3 |
| Desktop/Mobile P1 边界 | 查看、审批、通知、轻应用 | 完整离线写入放 P2 |
| 试点 region 与数据驻留 | 上海 | 对象存储、备份与运行面同境 |
| Workspace 与 Dedicated Pod 权益 | 分层套餐 | 基础层含 Workspace；高阶层叠加 Dedicated Pod 配额与运行保障 |

上述决定不改变已冻结的对象契约。P1 编码仍须在 M4b/M4c/M4d 契约冻结后启动。

## 11. 相关文档

- [信息架构](IA.md)
- [UX 设计](UX-DESIGN.md)
- [产品指引](../PRODUCT-GUIDE.md)
- [总体架构](../02-architecture/ARCHITECTURE.md)
- [安全模型](../02-architecture/SECURITY.md)
- [Known Gaps](../../apps/control-plane/KNOWN_GAPS.md)
- 旧 G3 线框与评审仅作历史资料，与 v3.1 冲突时以本稿为准
