# 桌面端发行说明（Windows / macOS，unsigned-dev）

> 适用版本：OpenDream Code desktop `0.1.0`（P1 item 26 桌面端发行切片）
> 状态：**unsigned-dev 开发构建**；未签名、未公证、无自动更新、无 GitHub Release / 公开静态下载。

## 1. owner 问题与结论

问题：为什么之前看不到 Windows / macOS 桌面应用？

在本切片之前：

- `apps/desktop` 只有 Electron 源码和单一 Windows NSIS 配置，没有 macOS 的 dmg/zip 打包配置与图标；
- 没有桌面端 CI 打包矩阵，也没有任何已构建安装包产物；
- 门户首页的下载按钮指向 `/downloads/OpenDreamCode-Setup.exe`，但 `apps/console/public/downloads/` 只有 README，安装包从未提交，因此该链接为 404；
- 控制台 `/devices` 的“下载桌面端”指向 GitHub `/releases/latest`，而仓库当前没有任何 GitHub Release。

本切片之后：

- Windows x64（NSIS）与 macOS x64 / arm64（DMG + ZIP）均有真实打包配置；
- GitHub Actions 工作流 `desktop-build.yml` 在 `windows-latest` 与 `macos-latest` 上分别构建并上传 `unsigned-dev` artifact，附 SHA-256 与构建清单；
- 门户与 `/devices` 不再提供不存在的静态直链或 Release 链接，而是诚实展示构建状态、期望产物与 GitHub Actions artifact 获取方式；
- 桌面端渲染器从「本地 opencode 配对/同步/启动」改为**最小真实只读 P1 工作台**：通过设备 token 直连控制面读取 `/api/v1/tasks`、`/api/v1/approvals`、`/api/v1/notifications`，带加载/空/错误/设备已撤销四种状态，无示例/伪造数据；
- 打包/安装后的应用在 CI 中由 `scripts/smoke-packaged.mjs` 拉起（临时 SQLite 控制面，用完即清），验证主窗口加载、工作台渲染、真实 200 与撤销/伪造 token 的 401，证据写入 `smoke-evidence.json`。

结论：**现在有真实、可复现的跨平台 CI 构建产物，但它们是通过设备 token 读取真实控制面的未签名内部开发构建，不是正式发行版**；正式签名/公证、自动更新、公开静态托管仍是未完成项。

## 2. 构建矩阵与产物

| 平台 | Runner | 打包命令 | Target | GitHub Actions artifact | 产物 |
| --- | --- | --- | --- | --- | --- |
| Windows x64 | `windows-latest` | `npm run dist:win` | NSIS（x64） | `opendream-code-windows-x64-unsigned-dev` | `OpenDreamCode-Setup-0.1.0-x64-unsigned.exe` |
| macOS x64 | `macos-latest` | `npm run dist:mac` | DMG + ZIP（x64） | `opendream-code-macos-unsigned-dev` | `OpenDreamCode-0.1.0-x64-unsigned.dmg`、`OpenDreamCode-0.1.0-x64-unsigned.zip` |
| macOS arm64 | `macos-latest` | `npm run dist:mac` | DMG + ZIP（arm64） | `opendream-code-macos-unsigned-dev` | `OpenDreamCode-0.1.0-arm64-unsigned.dmg`、`OpenDreamCode-0.1.0-arm64-unsigned.zip` |

每个 artifact 还包含：

- `SHA256SUMS-windows-x64.txt` 或 `SHA256SUMS-macos.txt`
- `build-manifest.json`（版本、平台、runner、source SHA、文件大小与 SHA-256、签名状态）

校验脚本 `apps/desktop/scripts/collect-artifacts.mjs` 会拒绝缺失或小于 10 MiB 的“产物”，避免空文件/占位文件被上传。工作流权限为 `contents: read`，设置 `CSC_IDENTITY_AUTO_DISCOVERY=false`，不读取或写入任何签名凭据，也不创建 GitHub Release。

## 3. 如何获取

1. 打开 GitHub Actions 工作流：<https://github.com/SuHong615/opendream-cloud/actions/workflows/desktop-build.yml>
2. 选择针对目标提交的运行记录（`desktop-build`，矩阵为 Windows x64 + macOS）。
3. 在 Run 页面底部 Artifacts 区域下载对应平台的 artifact（需要登录 GitHub；artifact 保留 14 天）。
4. 解压后使用 `SHA256SUMS-*.txt` 校验每个文件：
   - Windows PowerShell：`Get-FileHash <file> -Algorithm SHA256`
   - macOS：`shasum -a 256 <file>`

门户首页与 `/devices` 页面只链接到上述工作流页面；门户当前不托管静态安装包，也不提供 `/downloads/...` 直链。`apps/console/public/downloads/` 仅保留说明文件，不提交任何 `.exe/.dmg/.zip`。

## 4. 签名、公证与更新状态

| 项 | 状态 | 说明 |
| --- | --- | --- |
| Windows Authenticode 签名 | ❌ 未完成 | 产物名为 `*-unsigned.exe`；SmartScreen 可能提示未知发布者 |
| Apple Developer ID 签名 | ❌ 未完成 | `mac.identity: null`；未签名 app/DMG |
| Apple 公证（notarization） | ❌ 未完成 | `mac.notarize: false`；Gatekeeper 会拦截直接双击，仅用于开发验证 |
| 自动更新 | ❌ 未完成 | 未接入 electron-updater，无更新源 |
| GitHub Release | ❌ 未发布 | 无签名凭据且未签名，本切片不创建 Release |
| 公开静态下载 / CDN | ❌ 未托管 | 门户明确说明并引导到写实 artifact |
| 正式签名凭据 | 未配置 | 仓库、CI、日志均不写入任何密钥/证书 |

后续若获得安全托管的签名凭据，再补签名/公证、更新源与 Release/制品库流程；在此之前不得把 `unsigned-dev` 产物称为正式签名安装包。

## 5. P1 范围边界

- 桌面端 P1 只做**只读工作台：任务 / 审批 / 通知查看 + 轻应用**；完整离线写入放 P2，Cloud 始终是唯一权威状态源。
- 审批与通知写操作、决定 API 依赖移动端决策接口，桌面端只读并复用同一接口，**不另立状态源**。
- 本切片只涉及桌面发行链（`apps/desktop` 打包配置、工作台渲染器与 `engine.cjs` 只读读取、`scripts/smoke-packaged.mjs`、`.github/workflows/desktop-build.yml`、门户与 `/devices` 下载入口、文档与测试），并仅放开 control-plane 三个只读路由对设备 token 的鉴权（`requireAnyPrincipal`），不触碰 `apps/mobile` 或 FileSpace。

## 6. 跨平台证据规则

- Windows 证据必须来自 `windows-latest` runner；macOS 证据必须来自 `macos-latest` runner（DMG 制作依赖 macOS 的 `hdiutil`，且不得用 Windows 本机/交叉构建冒充 macOS 通过）。
- CI 运行结束后，将目标 PR head 的 run 链接、artifact 名/大小/SHA-256 附在 PR 描述中；同一信息也记录在各 run 的 Job Summary 与 build-manifest.json。

## 7. CI 证据记录

- PR 描述记录目标 PR head SHA 对应的 `desktop-build` run 链接、Windows / macOS 矩阵结果以及每个产物的文件名、大小与 SHA-256。
- 每次 run 的相同信息同时写入该 run 的 Job Summary 和 artifact 内的 `build-manifest.json`；`SHA256SUMS-*.txt` 可用于本地复核。
- 打包后冒烟证据写入 `smoke-evidence.json`（主窗口加载、工作台可见、三个只读接口 200、伪造/撤销 token 401），随 artifact 一并上传并追加到 Job Summary；临时控制面进程与冒烟应用进程用完即清，不写 C 盘自启、不常驻本地服务。
- 安装包不是逐字节可复现构建：每次重新构建的 SHA-256 可能不同，因此请以目标 PR head 对应 run 的 artifact 与 manifest 为准，不要跨 run 复用校验值。