"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { P1ModuleShell } from "@/components/p1-module-shell";

export default function FilesPage() {
  return (
    <P1ModuleShell
      testId="files-page"
      eyebrow="Library · 文件空间"
      title="文件空间"
      summary="规划 Work 与 Studio 之间的 Artifact 文件浏览和复用。"
      scope="文件空间将汇聚任务产物、Skill 资源与共享资料，并沿用组织权限和保留策略。P0 仅说明规划范围，不提供上传、下载或删除入口。"
      dependencies={["统一 Artifact 元数据", "对象存储与保留策略", "组织权限及安全扫描"]}
    />
  );
}
