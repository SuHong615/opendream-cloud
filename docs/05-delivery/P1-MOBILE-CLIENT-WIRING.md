# P1 移动端最小闭环接线说明

- 范围：`apps/mobile`（React Native + Expo）以及审批写操作所需的**最小** control-plane 接口。
- 原则：云端控制面是唯一权威状态源；移动端只做查看/审批/通知/轻应用/设备；生产不回退 mock；完整离线写入为 P2。

## 方案选型

React Native + Expo（SDK 58 / RN 0.88 / React 19.3）。理由：仓库为 bun 工作区 + TypeScript，可共享
`packages/shared` 的权限模型，且只需一个 `apps/mobile` 包覆盖 iOS/Android；Expo 提供受管原生层
（`expo-secure-store`、`expo/fetch`、`expo-device`），避免手写原生工程与凭据存储。

## 移动端消费的接口（均为真实 control-plane 路由）

| 入口 | 方法 + 路径 | 权限键（客户端前置 + 服务端强制） |
| --- | --- | --- |
| 会话 | `GET /api/v1/auth/config`、`POST /api/v1/auth/dev-login`、`GET /api/v1/me`、`POST /api/v1/auth/refresh`、`POST /api/v1/auth/logout` | 会话 |
| 通知 | `GET /api/v1/notifications`、`POST /api/v1/notifications/:id/read`、`POST /api/v1/notifications/read-all` | `notify.read` |
| 任务 | `GET /api/v1/tasks`、`GET /api/v1/tasks/:id` | `work.task.read` / `work.artifact.read` |
| 审批 | `GET /api/v1/approvals`、`POST /api/v1/approvals/:id/decision` | `approval.read` / `approval.decide` + `app.entitlement.approve` 或 `mcp.tool.approve` |
| 轻应用 | `GET /api/v1/apps?scope=work`、`GET /api/v1/deployments?status=running` | `app.read` / `app.deployment.read` |
| 我的设备 | `GET /api/v1/devices`、`POST /api/v1/devices`、`POST /api/v1/devices/:id/revoke` | `device.register` / `device.manage` |

## 本次 control-plane 增量（审批写操作）

原有 M6 只读审批聚合无写接口。为让移动端“批准/拒绝”真正闭环，在既有权限/RLS/审计模式下补齐：

- 路由：`POST /api/v1/approvals/:id/decision`（`apps/control-plane/src/routes/approvals.ts`）。
  - 请求体 `{ source: app_entitlement|mcp_tool, decision: approve|reject, reason? }`。
  - CSRF 强制；`approval.decide` + 来源特定权限（`app.entitlement.approve` / `mcp.tool.approve`）双重校验。
  - 决策范围比读范围更严：org_admin 全租户，team_admin 仅其管理团队；申请人不得决定自己的申请。
  - 幂等：重复提交相同目标状态返回 `changed=false`；冲突状态返回 409 `invalid_state_transition`。
- 仓储：`apps/control-plane/src/repositories/approvals.ts` 新增 MCP 调用审批查找/决策（`UPDATE ... WHERE status='pending'`）；应用权益决策复用现有 `decideAppEntitlement`。
- 审计：每次实际状态变更写一条 `approval.decided`；越权/自批写 `authz.denied`（`applicant_cannot_decide` / `team_scope`）。
- 契约：`docs/02-architecture/openapi.yaml` 登记新路径与 `ApprovalDecisionRequest` / `ApprovalDecision` schema。

## 会话与凭据边界

- Session Cookie 为 `__Host-` + `Secure` + HttpOnly，由 Expo 平台 cookie jar 持有；JS 从不读取或持久化会话凭据。
- `EXPO_PUBLIC_API_BASE_URL` 仅接受 http/https 公开地址，拒绝用户名/密码、查询串与片段；`.env` 不提交。
- 写操作携带 `x-csrf-token`（内存 + `expo-secure-store` 持久化，随响应头轮换）。
- OIDC 移动端原生回调与移动端会话交换不在 P1 范围；服务端未启用 dev_login 时客户端如实显示“未接入”，不伪造登录。

## 未覆盖 / 后续

- iOS/Android 真机或模拟器 UI 运行未验证（Windows 本机仅静态检查 + 单元/组件测试 + Android prebuild）。
- 正式商店签名包 / EAS 构建未完成：仓库没有 `apps/mobile/eas.json`，未配置 EAS 云端构建或商店签名凭据；当前仅有本地 Expo 运行与 CI prebuild 检查，无签名产物。
- 组件测试等价运行证据：`bun run test`（91 用例，Windows 本机 headless，`react-test-renderer` 挂载真实屏幕与 `MobileApp` 会话流，host 原语 mock、API 端点默认失败逐用例注入、不启动本地服务、不把 fixture 冒充组织真实数据），覆盖五个入口的加载/空态/错误/权限/撤销与审批幂等/409/自批拒绝，以及会话流 smoke；详见 `apps/mobile/README.md` 的“覆盖与未覆盖”表。CSRF 由 `api-client` 单元测试核验（附加/轮换/省略）。
- 完整离线写入队列为 P2。
- 轻应用入口依赖服务端返回真实 URL；当前无 URL 时显示“暂无可用入口”。
- 相关证据与命令见 `apps/mobile/README.md`。
