"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { P1ModuleShell } from "@/components/p1-module-shell";

export default function LegionsPage() {
  return (
    <P1ModuleShell
      testId="legions-page"
      eyebrow="Work · 数字军团"
      title="数字军团"
      summary="规划多个数字员工围绕复杂 Task 协同分工，并通过 Run 追踪整体执行。"
      scope="数字军团将在数字员工之上编排分工、会商与交付责任，复用统一的 Task、Run 和 Artifact 契约。P1 仅开放只读规划，不提供创建军团或执行任务入口。"
      dependencies={["数字员工与 Run 编排", "跨员工任务分配与权限", "协作过程审计与结果归档"]}
    />
  );
}
