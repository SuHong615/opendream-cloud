# 桌面端安装包分发（不托管二进制）

本目录**不提交也不托管**任何安装包或空占位文件，门户也不提供 `/downloads/...` 静态下载直链；直接放 `.exe` 会产生过期或 404 的可下载入口。

当前桌面端构建方式：

- 由 GitHub Actions 工作流 [`desktop-build.yml`](../../../../.github/workflows/desktop-build.yml) 在 `windows-latest` 与 `macos-latest` 矩阵上构建；
- 产物统一标记为 `unsigned-dev`（Windows 未做 Authenticode 签名；macOS 未做 Developer ID 签名与公证）；
- 从该工作流的某次 run 下载 artifact（GitHub 登录可见，保留 14 天）：
  - Windows x64：`opendream-code-windows-x64-unsigned-dev` → `OpenDreamCode-Setup-0.1.0-x64-unsigned.exe`
  - macOS x64/arm64：`opendream-code-macos-unsigned-dev` → `OpenDreamCode-0.1.0-{x64,arm64}-unsigned.{dmg,zip}`
- 下载后用 artifact 内的 `SHA256SUMS-*.txt` 核对 SHA-256。

后续若启用正式签名与 GitHub Release / 企业制品库 / CDN，再同步更新门户入口；详见 [桌面端发行说明](../../../../docs/05-delivery/DESKTOP-DISTRIBUTION.md)。
