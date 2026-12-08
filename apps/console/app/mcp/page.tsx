"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { P1ModuleShell } from "@/components/p1-module-shell";

export default function McpPage() {
  return (
    <P1ModuleShell
      testId="mcp-page"
      eyebrow="Library · MCP 连接与工具"
      title="MCP 连接与工具"
      summary="规划组织级 MCP 连接、工具发现与授权治理能力。"
      scope="MCP 模块将统一管理服务器连接、工具清单和访问授权，并将调用纳入能力与审计链路。P0 不提供连接创建、工具启用或执行入口。"
      dependencies={["MCP 连接与健康检查契约", "工具清单与权限模型", "调用审计和用量计量"]}
    />
  );
}
