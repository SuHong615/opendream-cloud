"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { P1ModuleShell } from "@/components/p1-module-shell";

export default function EmployeesPage() {
  return (
    <P1ModuleShell
      testId="employees-page"
      eyebrow="Work · 数字员工"
      title="数字员工"
      summary="围绕 Task、Run 与 Artifact 规划可配置、可审计的数字员工协作能力。"
      scope="数字员工将承载角色职责、技能组合与任务执行策略，并以 Run 记录执行过程、以 Artifact 沉淀交付物。P0 仅展示规划边界，不创建示例员工。"
      dependencies={["统一 Task / Run 生命周期", "技能与 MCP 工具授权", "Artifact 存储与审计链路"]}
    />
  );
}
