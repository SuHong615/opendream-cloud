# OpenDream Code 桌面端

OpenDream 的**本地工具引擎**（Electron），与云端工作区组成双引擎：

- 云端：托管工作区、应用中心、团队协作、审计
- 桌面端：**只读 P1 工作台**（任务 / 审批 / 通知）+ 可选的本地 opencode 引擎；**不含应用中心**
- 模型：从云端模型中心自动同步到 `~/.config/opencode/opencode.json`，请求经控制面模型代理，本机不落 Provider API Key
- MCP：自动写入配置，首次使用由 `npx` 自动安装（filesystem/memory/sequential-thinking + 云端已发布 MCP）

## 工作台（P1 只读）

应用打开即进入**只读工作台**，通过设备 token 直接读取真实控制面 `/api/v1/tasks`、`/api/v1/approvals`、`/api/v1/notifications`，带加载/空/错误/设备已撤销四种状态，不展示任何示例或伪造数据。审批与通知只读，写操作与决定 API 复用移动端同一接口，桌面端不另立状态源。

本地 opencode 是**显式可选**能力，不是打开工作台的前置条件，也不会随应用自动启动。

## 开发

```bash
cd apps/desktop
npm install
npm start
```

仅当需要「本地 opencode」可选能力时，才要求本机已安装 `opencode`（`npm i -g @opencode/cli`），或在环境变量中指定：

```bash
OPENCODE_BIN=C:\path\to\opencode.exe
```

## 配对流

1. 控制台 → 设备与桌面端 → 「生成配对码」
2. 桌面端填写云端地址与配对码 → 连接
3. 工作台读取任务 / 审批 / 通知（设备 token 鉴权，只读）
4. （可选）「启动本地引擎」→ 打开本地 opencode 工作台

## 打包（unsigned dev）

P1 只通过对应平台的 CI runner 产出真实安装包：Windows 用 `windows-latest`，macOS 用 `macos-latest`；不要在 Windows 上交叉构建 macOS 并把它当作通过证据。

```bash
cd apps/desktop
npm ci

# Windows x64（NSIS，windows-latest）
npm run dist:win
# macOS x64 + arm64（DMG + ZIP，macos-latest）
npm run dist:mac
```

桌面端当前没有运行时 npm 生产依赖，`build.beforeBuild` 指向 `scripts/before-build.cjs` 并返回 `false`，避免 electron-builder 误把 monorepo 根依赖打进安装包；以后新增运行时依赖时需同步调整此打包边界。

产物在 `apps/desktop/dist/`，文件名统一带 `unsigned` 后缀：

| 平台 | 产物 |
| --- | --- |
| Windows x64 | `OpenDreamCode-Setup-0.1.0-x64-unsigned.exe` |
| macOS x64 | `OpenDreamCode-0.1.0-x64-unsigned.dmg`、`OpenDreamCode-0.1.0-x64-unsigned.zip` |
| macOS arm64 | `OpenDreamCode-0.1.0-arm64-unsigned.dmg`、`OpenDreamCode-0.1.0-arm64-unsigned.zip` |

构建完成后用脚本校验并暂存（产物不小于 10 MiB 才会通过）：

```bash
node scripts/collect-artifacts.mjs windows-x64   # 或 macos
```

脚本会复制到 `apps/desktop/release-artifacts/<platform>/`，并生成 `SHA256SUMS-<platform>.txt` 与 `build-manifest.json`。

## 打包后冒烟（CI）

`scripts/smoke-packaged.mjs` 在对应平台 runner 上启动打包/安装后的应用：临时拉起一个 SQLite 控制面（`ALLOW_DEV_LOGIN=1`，仅 CI 临时进程，用完即清），走真实 `dev-login → 配对码 → claim 设备 token` 链路，应用以 `OPENDREAM_SMOKE=1` 启动，校验主窗口加载、工作台渲染，并用设备 token 请求三个只读接口（期望 200），再用伪造 token 请求（期望 401）。证据写入 `smoke-evidence.json` 并追加 Job Summary。冒烟不写 C 盘自启、不常驻本地服务。

## 安装包分发与签名状态

- 当前产物全部是 **unsigned-dev**：未做 Windows Authenticode 签名，未使用 Apple Developer ID 签名或公证，也未接入自动更新。
- 仓库不提交安装包，`apps/console/public/downloads/` 只有说明文件，门户不再提供会 404 的静态下载直链；请通过 GitHub Actions 工作流 [`desktop-build.yml`](../../.github/workflows/desktop-build.yml) 在对应平台 runner 上构建，并下载该次 run 上传的 artifact（GitHub 登录可见，保留 14 天）。
- GitHub Release、公开静态托管/CDN、正式签名与公证、自动更新均未完成，详见 [桌面端发行说明](../../docs/05-delivery/DESKTOP-DISTRIBUTION.md)。
- P1 桌面端边界：只读工作台（任务/审批/通知查看）、轻应用；完整离线写入在 P2，Cloud 始终是唯一权威状态源。

## 安全

- 设备使用独立 token（`odc_…`），可在控制台随时断开
- 桌面端只保存设备 token；模型 Provider Key 不落本机，由控制面代理注入
- 桌面端不代理云端应用中心，不会拉取云端应用代码
