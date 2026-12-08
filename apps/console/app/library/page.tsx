"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import Link from "next/link";
import { AppShell } from "@/components/app-shell";
import { Banner, EmptyState } from "@/components/ui";

const ENTRIES = [
  {
    href: "/skills",
    title: "能力目录",
    description: "组织可复用的 Skill、工具与授权范围。",
  },
  {
    href: "/models",
    title: "模型中心",
    description: "企业模型供应商、默认模型与密钥边界。",
  },
  {
    href: "/mcp",
    title: "MCP 连接与工具",
    description: "文档库等企业系统的连接、工具清单与策略。",
  },
  {
    href: "/files",
    title: "文件空间",
    description: "组织文件与 Artifact 的存储边界（P1 开放上传与共享）。",
  },
] as const;

export default function LibraryPage() {
  return (
    <AppShell>
      <div className="oc-page" data-testid="library-page">
        <div className="oc-page-header">
          <div>
            <div className="oc-eyebrow">Library</div>
            <h1 className="oc-title">共享资产</h1>
            <p className="oc-subtitle">
              Work 与 Studio 共用的组织级资产：能力、模型、MCP 连接与文件；不单独对外设门户。
            </p>
          </div>
          <span className="oc-badge oc-badge-primary" data-testid="library-stage-badge">P0 只读</span>
        </div>

        <Banner tone="info" testId="library-readonly-banner">
          Library 的资产按组织与 Team 授权共享；上传、发布与共享审批属于 P1。
        </Banner>

        <section className="mt-6 grid gap-4 md:grid-cols-2" aria-label="共享资产入口">
          {ENTRIES.map((entry) => (
            <Link key={entry.href} href={entry.href} className="oc-card block p-5 transition-colors hover:bg-hover" data-testid={`library-entry-${entry.href.replace("/", "")}`}>
              <h2 className="text-md font-semibold">{entry.title}</h2>
              <p className="mt-2 text-sm leading-relaxed text-fg-secondary">{entry.description}</p>
            </Link>
          ))}
        </section>

        <div className="mt-8">
          <EmptyState
            title="知识库与模板将在 P1 接入"
            description="Library 目前只聚合已交付的能力、模型、MCP 与文件入口；企业知识库、模板市场与经验沉淀随 P1 开放。"
            testId="library-p1-empty"
          />
        </div>
      </div>
    </AppShell>
  );
}
