// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

export const DESKTOP_REPOSITORY_URL = "https://github.com/SuHong615/opendream-cloud";
export const DESKTOP_BUILD_WORKFLOW_FILE = "desktop-build.yml";
export const DESKTOP_BUILD_WORKFLOW_URL = `${DESKTOP_REPOSITORY_URL}/actions/workflows/${DESKTOP_BUILD_WORKFLOW_FILE}`;
export const DESKTOP_RELEASE_VERSION = "0.1.0";
export const DESKTOP_PUBLIC_STATIC_DOWNLOAD_AVAILABLE = false;
export const DESKTOP_SIGNING_STATUS = "unsigned-dev";
export const DESKTOP_ARTIFACT_RETENTION_DAYS = 14;
export const DESKTOP_P1_SCOPE = "只读工作台：任务/审批/通知查看、轻应用（完整离线写入在 P2）";
export const DESKTOP_UNCOVERED_ITEMS = [
  "Windows Authenticode 代码签名",
  "Apple Developer ID 签名与公证",
  "桌面端自动更新",
  "GitHub Release 与公开静态安装包托管",
  "审批/通知写操作与决定 API（依赖移动端决策接口，桌面端只读，不另立状态源）",
] as const;

export const DESKTOP_BUILD_TARGETS = [
  {
    id: "windows-x64",
    label: "Windows x64",
    format: "NSIS 安装包（.exe）",
    runner: "windows-latest",
    artifactName: "opendream-code-windows-x64-unsigned-dev",
    checksumFile: "SHA256SUMS-windows-x64.txt",
    files: [`OpenDreamCode-Setup-${DESKTOP_RELEASE_VERSION}-x64-unsigned.exe`],
    warning: "未做 Authenticode 签名，Windows SmartScreen 可能提示未知发布者。",
  },
  {
    id: "macos",
    label: "macOS x64 / arm64",
    format: "DMG 与 ZIP",
    runner: "macos-latest",
    artifactName: "opendream-code-macos-unsigned-dev",
    checksumFile: "SHA256SUMS-macos.txt",
    files: [
      `OpenDreamCode-${DESKTOP_RELEASE_VERSION}-x64-unsigned.dmg`,
      `OpenDreamCode-${DESKTOP_RELEASE_VERSION}-x64-unsigned.zip`,
      `OpenDreamCode-${DESKTOP_RELEASE_VERSION}-arm64-unsigned.dmg`,
      `OpenDreamCode-${DESKTOP_RELEASE_VERSION}-arm64-unsigned.zip`,
    ],
    warning: "未使用 Apple Developer ID 签名、未公证，仅用于开发验证；Gatekeeper 会拦截直接双击。",
  },
] as const;
