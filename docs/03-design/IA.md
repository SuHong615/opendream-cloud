# OpenDream Cloud 信息架构（IA v3.1）

- 版本：v3.1
- 日期：2026-12-07
- 状态：架构已确认并冻结；5 项 P1 业务决策已于 2026-12-07 由 owner 确认，不改变对象契约和本 IA
- 上位文档：[产品设计 v3.1](PRODUCT-DESIGN.md) · [产品指引](../PRODUCT-GUIDE.md) · [根 README](../../README.md)
- 适用范围：Cloud Web / Desktop / Mobile 的产品导航、页面职责、权限可见性和对象入口
- 替代关系：本稿取代 IA v1.3；旧 `4+1+1` 技术平面、旧四角色和“工作区即首页”不再作为产品导航依据

## 1. 信息架构目标

OpenDream Cloud 面向企业 AI 工作与开发，不把内部技术平面直接暴露给用户。信息架构要同时回答四个问题：

1. 普通员工从哪里完成工作；
2. Builder 从哪里构建、测试、发布和部署；
3. 团队从哪里复用知识、能力和已发布资产；
4. 管理员从哪里治理身份、权限、工具、文件、运行和成本。

产品采用“四层业务 + 三种终端 + 三个外部门户”：

```text
业务层  Work / Studio / Library / Admin
外部门户 Work / Studio / Admin
终端    Cloud Web / Desktop / Mobile
```

Library 是跨 Work、Studio、Admin 的共享资产层，不是第四个独立外部门户。

## 2. 设计原则

1. **按工作目标组织，不按微服务组织**：AgentCore、Harness、LoopForge、AgentLoop 等是实现职责，不进入一级导航。
2. **先给人下一步，再展示系统状态**：每个页面都有明确主操作、可恢复路径和真实空态。
3. **一个资源只有一个写入口**：UI 可以投影状态，但不能制造第二份业务事实。
4. **权限决定入口，服务端决定结果**：导航按 `/me.permissions` 过滤，越权仍由服务端返回 403/404 并写审计。
5. **未发布内容不可被当成生产能力**：草稿、测试中和未授权 Release 不进入 Work，不以 Mock 或假运行填充。
6. **长任务可离开、可回来、可追踪**：Task/Run 创建后不依赖当前页面继续执行，通知与历史始终可恢复。
7. **Cloud 是唯一权威**：Desktop/Mobile 只缓存和发起受控操作，以游标、幂等键和冲突处理同步。
8. **阶段诚实**：P0 真实、P0 壳/真实空态、进行中、P1 规划必须在页面和文档中明确区分。

## 3. 用户、角色与授权域

### 3.1 六类角色

| 角色 | 主要目标 | 默认落点 | 核心边界 |
| --- | --- | --- | --- |
| `viewer` | 使用已授权应用、发起自己的任务、查看结果与文件 | `/work/overview` | 不创建、发布、部署或管理连接 |
| `builder` | 构建员工、Workflow、应用和军团，提交发布与部署 | `/studio/projects` | 生产发布、部署受 Team ACL、grant 与审批约束 |
| `operator` | 处理运行异常、接管、停止和恢复 Deployment | `/admin/runtime` | 不默认读取员工工作内容 |
| `team_admin` | 管理本团队、成员、资源、权益审批和成本 | `/admin/org` | 不能越过 org 级安全策略 |
| `org_admin` | 治理全租户身份、模型、能力、MCP、运行、文件、配额与工作区权益 | `/admin/org` | 所有敏感操作仍受审计与合规约束 |
| `auditor` | 只读检查元数据、审计、成本和合规证据 | `/admin/audit` | 不返回敏感内容或业务正文 |

角色是租户内授权起点，不替代 Team ACL 和资源 grant。所有跨租户访问按 404 处理；同租户跨团队无权按 403 处理并记录 `authz.denied`。

新建个人或自建组织的创建者由服务端在同一事务内自动获得默认 Team 的一条 active Workspace 权益，并写入 `workspace_entitlement.bootstrap` 审计；通过邀请、JIT 或 SCIM 加入既有组织的成员不自动获得权益。`org_admin` 额外拥有 `workspace.entitlement.apply`，但任何申请人均不能审批自己的申请，服务端返回 403 并记录 `authz.denied`。

### 3.2 权限可见性

- 仅展示用户至少拥有一个子项权限的一级入口。
- 页面内按钮按动作权限拆分：`read`、`create`、`manage`、`publish`、`deploy`、`operate`、`approve`、`revoke` 不混用一个键。
- 无权限但具备申请路径时，展示“申请权限”，不展示可点击的假功能。
- 前端隐藏只改善体验，不是安全边界；服务端必须再次校验 org、Team、ACL、grant、权益和配额。
- 新增权限键必须先进入 shared 契约、`/me.permissions` 与六角色矩阵，再进入导航或页面。

## 4. 全局导航

### 4.1 顶部上下文

所有已登录页面统一保留：

- 当前组织与组织切换；
- 当前 Team 上下文；
- 全局搜索/命令面板；
- 任务与审批通知；
- 帮助、反馈和个人设置；
- Cloud/Desktop/Mobile 设备与同步状态。

切换组织必须重新获取 `/me`、权限、可见导航和资源；不能沿用上一组织的缓存。

### 4.2 一级导航

| 一级入口 | 面向用户 | 默认首页 | 主要职责 |
| --- | --- | --- | --- |
| Work | 员工、业务使用者 | `/work/overview` | 使用应用、员工、军团，处理任务、结果、文件和审批 |
| Studio | Builder、交付团队 | `/studio/projects` | 构建、测试、评测、发布、部署与回滚 |
| Library | 所有拥有共享资产权限的用户 | 从全局搜索或上下文进入 | 搜索、复用和引用知识、模板、能力、模型、MCP 与已发布资产 |
| Admin | Team Admin、Org Admin、Operator、Auditor | `/admin/org` | 治理身份、权限、工具、文件、运行、审计与成本 |

默认落点由角色和权限共同决定。不得无条件把 `/workspaces` 作为所有用户首页。

### 4.3 路由地图

#### Work

```text
/work/overview       我的工作与下一步
/work/tasks          Task / Run / Artifact
/work/apps           应用中心
/work/legions        我参与的数字军团
/work/employees      可用数字员工
/work/files          我的/团队文件
/work/history        历史与复用
/work/approvals      待我审批
```

#### Studio

```text
/studio/projects       项目
/studio/employees      数字员工
/studio/legions        数字军团
/studio/workflows      Workflow
/studio/apps           应用构建
/studio/knowledge      知识库
/studio/integrations   MCP 与企业连接
/studio/evaluations    测试与评测
/studio/releases       发布物
/studio/deployments    部署与运行
```

#### Admin

```text
/admin/org              组织、团队、成员、角色、SCIM/JIT
/admin/identity         身份源、域名、会话与设备
/admin/models           模型目录、策略与凭证
/admin/capabilities     能力目录、授权与凭证
/admin/integrations     MCP 连接、工具、策略与审批
/admin/runtime          Runtime Profile、Deployment 与配额
/admin/storage          文件空间、留存、配额与扫描
/admin/audit            审计
/admin/cost             用量、成本与预算
```

#### Library

Library 可嵌入 Work/Studio 的资源选择器，也可提供独立检索视图。资产卡片至少展示：所有者、所属 Team、版本、发布状态、可见性、当前权限和引用入口。Library 失败时不能回退到全局 Mock 数据。

### 4.4 旧路由迁移

| 旧入口 | 新落点 |
| --- | --- |
| `/workspaces` | 按角色进入 Builder 工作区或 Work 首页 |
| `/apps` | 有构建权限进入 `/studio/apps`，否则进入 `/work/apps` |
| `/models`、`/skills`、`/prompts` | Library 检索或 Admin 治理，按权限选择 |
| `/mcp` | Builder 进入 `/studio/integrations`；管理员进入 `/admin/integrations` |
| `/employees`、`/squads` | 使用进入 Work；构建进入 Studio；治理进入 Admin |
| `/eval`、`/experiments` | 并入 `/studio/evaluations` |
| `/org`、`/usage`、`/audit` | 并入对应 Admin 页面 |

迁移使用页面级 SSR 重定向，可保留 query；`#hash` 不作为 P0 契约。`/` 保持公开企业门户，已登录用户按权限跳转。

## 5. 页面职责

### 5.1 Work

| 页面 | 核心问题 | 主操作 | 关键状态 |
| --- | --- | --- | --- |
| 我的工作 | 我现在要做什么 | 继续任务、发起应用、处理审批 | 待处理、运行中、需人工、失败 |
| 应用中心 | 哪些应用可用于工作 | 查看、申请、启动 Task | 无权限、无权益、未发布、空态 |
| 任务与运行 | 执行到哪一步 | 取消、重试、查看 Artifact | queued/running/waiting/failed/succeeded |
| 数字员工 | 谁可以协助完成工作 | 选择员工发起 Task | 当前 Release、可用范围、暂停 |
| 数字军团 | 哪套 AI 运营组合可承接场景 | 发起任务、查看交接、审批升级 | pilot/active/paused/degraded |
| 文件 | 结果和共享资料在哪里 | 查看、下载、在授权下分享 | scanning/unavailable/retention |
| 审批 | 哪些决定需要我 | 通过、拒绝、补充信息 | pending/expired/conflict |

### 5.2 Studio

Studio 以“项目 → 构建 → 评测 → Release → Deployment”组织，不以资产类型堆独立首页。

- 项目页展示草稿、当前 Release、部署、最近运行和阻塞项；
- 构建工作台按对象类型提供员工、Workflow、应用和军团编辑器；
- 评测页固定被测 Release 候选、数据集、评估器、结果和门禁；
- Release 页面只能创建/发布新版本，不允许原地修改已发布内容；
- Deployment 页面展示运行状态、资源、成本、事件和回滚入口，不提供裸 Pod CRUD；
- 未完成 M4b/M4c/M4d 契约前，只做真实壳与空态，不提前铺设假业务交互。

### 5.3 Admin

Admin 以治理任务组织：

- 身份与 Team：组织切换、成员、角色、Team ACL、SCIM/JIT；
- 能力与模型：目录、策略、凭证状态、授权；
- MCP：连接、工具、策略、审批、调用审计；
- 运行：Runtime Profile、Deployment、配额和异常；
- 文件：空间、留存、扫描、配额和访问证据；
- 审计与成本：按 org/team/app/release/deployment/runtime 归因。

## 6. 核心对象与页面映射

| 对象 | 用户入口 | 构建/写入口 | 治理入口 | 不变量 |
| --- | --- | --- | --- | --- |
| Team | Work/Admin 上下文 | Admin | Admin | 人的授权域，不是 AI 组织 |
| Digital Employee | Work | Studio | Admin | 只使用已发布 Release |
| Application | Work | Studio | Admin | 未发布不可使用 |
| Workflow | Work（经应用/军团） | Studio | Admin | 固定依赖版本 |
| Digital Legion | Work | Studio | Admin | 仅显式 binding，不推断权限 |
| Release | 详情/部署 | Studio | Admin | 发布后不可变、只追加 |
| Deployment | Work 运行入口 | Studio | Admin | 控制面唯一写入口 |
| MCP Tool | 应用/员工运行上下文 | Studio | Admin | 默认拒绝，按策略与 grant 授权 |
| FileSpace | Work/Studio | Studio/Work | Admin | org RLS + 空间 ACL |
| Task/Run/Artifact | Work | Work | Admin 元数据 | Artifact 历史不删除 |
| Device | 全局设备入口 | 设备注册 | Admin | 撤权后清理缓存 |

Pod 不是产品对象，不出现在导航、对象选择器或用户任务中。

## 7. 关键旅程

### J1 员工使用应用并完成一次工作

```text
登录 → Work 首页
→ 应用中心 / 数字员工 / 军团
→ 校验可见性、权益与配额
→ 发起 Task
→ 离开页面
→ 通知或任务列表查看 Run
→ 等待审批 / 成功 / 失败重试
→ Artifact 与文件
→ 分享、复用或发起新版本
```

要求：Task 创建成功后不依赖当前页面存活；失败保留原因和 Run 历史；无权限显示申请路径；不伪造运行中状态。

### J2 Builder 发布并部署应用

```text
Studio 项目
→ 编辑 Application / Employee / Workflow / Legion
→ 绑定知识、工具、模型策略和输入输出契约
→ 评测门禁
→ 创建 Release draft
→ publish 不可变 Release
→ 选择 shared/dedicated Runtime Profile
→ 创建 Deployment
→ 观察状态与事件
→ 停止 / 回滚 / 安全删除
```

要求：`app.publish` 只负责 Release；`app.deploy` 创建或重建 Deployment；`app.deployment.read/manage` 负责状态、停止、回滚和删除。Pod 状态只以 Deployment 投影呈现。

### J3 管理员接入 MCP 并授权

```text
Admin → MCP Connection
→ 凭证与连接校验
→ 同步 Tool 目录
→ 配置 Tool Policy 与审批点
→ 给 Team/User 建 grant
→ 运行中工具调用逐次鉴权
→ 查看调用审计、拒绝与成本
```

工具默认拒绝。控制面是 Connection/Tool/Policy 的唯一权威，mcp-hub 只执行协议与连接。

### J4 跨端审批与协作

```text
Cloud/Studio 发起审批
→ Mobile 接收通知并查看最小上下文
→ 通过 / 拒绝 / 要求补充
→ Cloud 更新权威状态
→ Desktop/Mobile 通过游标同步
→ 撤权时下发缓存清理
```

P1 只做审批、查看、通知和轻应用；完整离线写入放 P2。

### J5 管理文件空间

```text
Team/项目/应用/Deployment 创建 FileSpace
→ 绑定 ACL 与 retention
→ P1 上传、版本、扫描和共享
→ Run 读取已授权文件
→ 产物写回授权空间
→ 删除 Deployment 时按 retention 保留或销毁
```

P0 只提供空间注册壳与只读列表；不把本地文件或对象存储 URL 当成第二事实源。

## 8. 全局状态与异常

| 场景 | 用户看到什么 | 必要动作 |
| --- | --- | --- |
| Loading | 骨架和不确定进度 | 不显示假数据 |
| Empty | 真实空态 + 有权限的创建入口 | 无权限时给申请路径 |
| Running | 阶段、最近事件、离开提示 | 可回到任务 |
| Waiting human | 谁审批、等待多久、如何升级 | 通知与代办 |
| Failed | 可理解原因、关联 ID、重试/退回 | 不自动掩盖 |
| Blocked | 缺权限、权益、配额或依赖 | 直达申请或管理员 |
| Conflict | 版本或幂等冲突 | 刷新对比后重试 |
| Removed/Expired | 资源已删除或权限已撤销 | 返回安全落点并清缓存 |

错误语义使用稳定分类：400 validation、401 unauthenticated、403 forbidden、404 hidden/not found、409 conflict/idempotency、412 precondition。前端文案不得泄露其他租户是否存在。

## 9. 响应式与跨端

- Cloud Web：完整工作台，承载 Studio 与 Admin；
- Desktop：本地文件、IDE/终端和设备能力，保留与 Cloud 一致的 Work 上下文；
- Mobile：任务、审批、通知、轻应用、文件查看和军团看板；
- 同一对象在各端使用相同名称、状态和权限解释；
- 设备注册、同步游标和撤权是平台级能力，不是各页面自行实现；
- 手机不承载复杂构建器，桌面不维护第二份租户配置。

## 10. 当前阶段边界

### P0：真实

身份、六角色、组织切换、Team ACL、`team_id`、RLS、CI/部署门禁、Workspace entitlement 与工作区生命周期、模型、能力、审计与成本治理。

### P0：只做壳与真实空态

App Center、Digital Employee、Digital Legion、MCP Connection/Tool、FileSpace 只读列表、Deployment/Runtime 列表。壳页面必须调用真实 API 返回真实空集合，不使用 mock 或示例业务数据。

### P1

首个纵向闭环为企业知识运营数字军团：真实应用/员工/Workflow/军团、MCP、FileSpace、shared 与 dedicated Deployment、Task/Run/Artifact、审批、审计和成本。

2026-12-07 owner 已确认 P1 业务范围：

- **首个真实 MCP 系统**：文档库；先接检索、读取类只读工具，写入类工具走逐次授权与审批后再开放；
- **应用构建深度**：只做 Agent App 与 Workflow App，低代码/全代码构建放 P3；
- **Desktop/Mobile 边界**：只做查看、审批、通知和轻应用，完整离线写入放 P2；
- **试点与数据驻留**：主 region 固定上海，对象存储、备份与运行面同境；
- **权益打包**：采用分层套餐，基础层含 Workspace，高阶层叠加 Dedicated Pod 配额与运行保障。

P1 编码仍须在 M4b/M4c/M4d 对象契约冻结后启动；v3 UI 不得先行铺设。

### P2/P3

P2：完整离线写入、更多设备和场景扩展；P3：低代码/全代码应用构建与更大生态。具体内容以后续冻结规格为准。

## 11. IA 验收

- 登录后落点由 `/me.permissions` 决定，不硬编码 `/workspaces`；
- 六角色导航矩阵有自动化测试；
- 旧路由按权限重定向且不产生死链；
- 所有列表有 loading/empty/error/permission 四态；
- 移动端能完成审批和查看，不以桌面布局压缩实现；
- 所有未发布 Release 在 Work 不可见；
- 所有 Deployment 页面不暴露裸 Pod 操作；
- 所有创建动作校验 org、Team、grant、权益与配额；
- 所有敏感动作写审计并返回可追踪 ID；
- 页面无全局 mock fallback，开发数据仅在显式开发模式可用。

## 12. 文档关系

- 产品对象、阶段和路线图：[根 README](../../README.md)
- 产品能力说明：[PRODUCT-GUIDE.md](../PRODUCT-GUIDE.md)
- UX 原则与交互：[UX-DESIGN.md](UX-DESIGN.md)
- 设计系统：[DESIGN-SYSTEM.md](DESIGN-SYSTEM.md)
- P1 详细规格：以 item 冻结稿和后续 M4b/M4c/M4d 契约为准
- 历史 G3 线框：[SCREENS.md](SCREENS.md)；若与 v3.1 冲突，以 v3.1 为准
