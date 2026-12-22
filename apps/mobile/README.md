# OpenDream Cloud 移动端（P1 最小闭环）

React Native + Expo 的跨平台移动客户端，只做**查看、审批、通知、轻应用、设备**五类最小闭环。
云端控制面（`apps/control-plane`）是唯一权威状态源；本客户端不写离线队列、不回退 mock。

- SDK：Expo SDK 58 / React Native 0.88 / React 19.3
- 原生标识：iOS `cloud.opendream.mobile`（bundleIdentifier），Android `cloud.opendream.mobile`（package）
- 会话：HttpOnly Session Cookie 由 Expo 平台网络栈（`expo/fetch`）持有；JS 不读取、不保存会话凭据
- 本地非凭据状态（CSRF token、本机注册设备元数据、设备撤销标记）写入 `expo-secure-store`（iOS Keychain / Android Keystore）

## 目录

```
App.tsx / index.ts          Expo 入口；注入运行时配置
src/config.ts               EXPO_PUBLIC_API_BASE_URL 校验（只允许 http/https、无凭据/查询串）
src/api/                    fetch 客户端、错误信封、各端点、类型
src/auth/                   会话/权限判定、SecureStore 封装
src/screens/                通知/任务/审批/轻应用/设备 五个入口
src/ui/                     原语、主题、格式化（React Native 宿主原语，测试中 mock 为宿主桩）
test/                       bun 单元 + react-test-renderer 组件测试
scripts/prebuild-check.mjs  CI 可执行的 Expo prebuild 检查（Android+iOS；Windows 本机只验 Android）
```

## 本地运行

```bash
# 1) 从仓库根安装依赖（bun 工作区）
bun install

# 2) 配置云端 API base（公开地址；不要把账号/密码/Cookie/令牌放进 EXPO_PUBLIC_*）
cd apps/mobile
cp .env.example .env
# 编辑 .env：EXPO_PUBLIC_API_BASE_URL=https://<你的云端控制面域名>

# 3) 启动 Metro / 运行到设备或模拟器
bun run start            # Expo Dev Server
bun run android          # 需要 Android 模拟器或已连接真机
bun run ios              # 需要 macOS + Xcode + iOS 模拟器
```

开发登录只在服务端 `/api/v1/auth/config` 明确启用 `dev_login` 时展示；否则显示“OIDC 登录尚未接入移动端回调”，不会伪造登录成功。OIDC 浏览器登录的移动端原生回调与移动端会话交换不在 P1 范围。

## 检查命令

```bash
bun run typecheck        # tsc --noEmit
bun run lint             # eslint --max-warnings=0
bun run test             # bun test test（91 用例：api client / endpoints / 会话存储 / 五个屏幕 + 会话流 smoke）
bun run prebuild:check   # expo prebuild 生成原生工程并校验 bundle id / applicationId，随后清理
```

`prebuild:check` 在 Linux/macOS CI 生成并校验 Android 与 iOS 两个原生工程；Windows 本机只生成 Android（Expo 不产出 iOS 工程），同时从 Expo 配置校验 iOS bundleIdentifier。生成目录 `android/`、`ios/`、`.expo/` 均被 `.gitignore` 忽略。

## 覆盖与未覆盖

覆盖（均有真实接口 + 测试）：

| 入口 | 接口 | 说明 |
| --- | --- | --- |
| 通知 | `GET /api/v1/notifications`、`POST /:id/read`、`POST /read-all` | 已读/未读过滤、本人可标已读、他人只读 |
| 任务 | `GET /api/v1/tasks`、`GET /api/v1/tasks/:id` | 列表 + 详情（run/artifact/event） |
| 审批 | `GET /api/v1/approvals`、`POST /api/v1/approvals/:id/decision` | 批准/拒绝，服务端幂等（重复同决策返回 `changed=false`） |
| 轻应用 | `GET /api/v1/apps?scope=work`、`GET /api/v1/deployments?status=running` | 只读已发布应用；入口地址只采用接口返回的真实 URL |
| 我的设备 | `GET /api/v1/devices`、`POST /api/v1/devices`、`POST /api/v1/devices/:id/revoke` | 注册/撤销；撤销本机设备触发会话失效 |

组件测试等价运行证据（`bun run test`，Windows 本机 headless，`react-test-renderer` 挂载真实屏幕组件，host 原语 mock，API 端点一律默认失败、逐个按用例注入；不启动任何本地服务、不把 fixture 冒充组织真实数据）：

| 被测单元 | 状态覆盖 |
| --- | --- |
| `NotificationsScreen` | 权限拒绝（不调接口）、加载→真实行、本人标已读/他人只读、全部已读、未读过滤+空态、服务端错误+request_id+重试、403→权限态 |
| `TasksScreen` | 权限拒绝、加载→真实行、详情导航与 run/artifact/event 渲染、详情缺 `work.artifact.read` 不发请求、空态、列表错误+重试、403→权限态 |
| `ApprovalsScreen` | 权限拒绝、加载→行、自批拒绝、来源权限拒绝、批准需服务端确认后才刷新、拒绝+幂等重复（`changed=false`）、409 冲突刷新、403 决策→权限态、空态+错误+重试 |
| `AppsScreen` | 权限拒绝、加载→行+真实部署 URL 打开、无真实 URL 显示“暂无可用入口”、openUrl 失败、部署查询失败告警仍显示应用、无 `app.deployment.read` 跳过部署查询、空态+错误+重试 |
| `DevicesScreen` | 缺 `device.register` 阻止注册、加载→行+按角色裁剪撤销按钮、注册成功显示一次性配对码并刷新、注册 403→权限态、撤销本机设备触发会话失效回调、空态+错误+重试 |
| `MobileApp` 会话流 smoke | 无效 API base、运行时未初始化、OIDC 未接入、开发登录→登录成功渲染五个入口、登出、撤销标记恢复、启动探针非 401 错误、运行中 401 信号→会话失效 |

`api-client` 单测覆盖 CSRF 附加/轮换/省略、错误信封映射、超时/中止/网络错误、无 mock 回退、401 全局回调仅触发一次；`endpoints` 单测核对每个真实路径/方法/载荷；`session-storage` 单测覆盖非凭据本地状态与严格反序列化。这些是单元级，不等同于屏幕渲染，与上表组件测试共同构成可复验的等价运行证据。

未覆盖 / 如实标注：

- 未在 iOS/Android 真机或模拟器上验证过 UI 运行（本机为 Windows，仅做静态检查、单元/组件测试与 Android prebuild 检查）；需要 E 盘或 macOS 运行时/模拟器才能补齐真机视觉与手势验证。
- 正式商店签名包 / EAS 构建未完成：仓库没有 `apps/mobile/eas.json`，未配置 EAS 云端构建或商店签名凭据；当前仅有本地 Expo 运行与 CI prebuild 检查，无签名产物。
- OIDC 移动端原生回调未实现（P1 范围外）。
- 完整离线写入队列为 P2，本客户端不实现。
- 轻应用“打开入口”依赖服务端返回真实 URL；当前接口不返回 URL 时显示“暂无可用入口”，不伪造链接。

## 安全约定

- `EXPO_PUBLIC_API_BASE_URL` 只接受 http/https，拒绝用户名/密码、查询串与片段。
- 写操作自动携带 `x-csrf-token`（内存 + SecureStore 持久化，响应头轮换更新）。
- 生产错误只展示错误/空态，绝不回退 mock 或示例组织数据。
