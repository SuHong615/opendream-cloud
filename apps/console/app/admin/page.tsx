"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import Link from "next/link";
import { useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { Banner } from "@/components/ui";
import { api } from "@/lib/api";

const SECTIONS = [
  {
    title: "身份与组织",
    description: "组织信息、Team、成员与六角色；邀请、改角色与 Team ACL 对齐真实 API。",
    links: [
      { href: "/org", label: "组织与团队" },
      { href: "/org/identity", label: "身份与 SCIM 接入" },
    ],
  },
  {
    title: "模型与能力",
    description: "企业模型供应商、默认模型与密钥边界；能力目录与授权范围。",
    links: [
      { href: "/models", label: "模型中心" },
      { href: "/skills", label: "能力目录" },
    ],
  },
  {
    title: "安全与接入",
    description: "企业接入检查清单、MCP 连接与工具策略；P0 只读审计入口。",
    links: [
      { href: "/onboarding", label: "企业接入清单" },
      { href: "/mcp", label: "MCP 连接与工具" },
    ],
  },
  {
    title: "运行与成本",
    description: "运行面、审计日志、用量与配额；成本按组织/团队/应用归属。",
    links: [
      { href: "/deployments", label: "运行面" },
      { href: "/audit", label: "审计日志" },
      { href: "/usage", label: "用量与配额" },
    ],
  },
] as const;

export default function AdminPage() {
  const [connections, setConnections] = useState<number | null>(null);
  const [running, setRunning] = useState<number | null>(null);
  const [deployments, setDeployments] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api.listMcpConnections().then((response) => { if (!cancelled) setConnections(response.items.length); }).catch(() => undefined);
    void api.listDeployments().then((response) => {
      if (cancelled) return;
      setDeployments(response.items.length);
      setRunning(response.items.filter((item) => item.status === "running").length);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, []);

  return (
    <AppShell>
      <div className="oc-page" data-testid="admin-page">
        <div className="oc-page-header">
          <div>
            <div className="oc-eyebrow">Admin</div>
            <h1 className="oc-title">管理</h1>
            <p className="oc-subtitle">
              组织管理员与审计员的治理入口：身份、Team、模型、能力、MCP、运行面、审计与配额。
            </p>
          </div>
          <span className="oc-badge oc-badge-primary" data-testid="admin-stage-badge">P0 治理</span>
        </div>

        <Banner tone="info" testId="admin-readonly-banner">
          本页按角色权限渲染入口；无权限的模块在侧栏与页面上都不会出现，服务端仍会独立校验。
        </Banner>

        <section className="mt-6 grid gap-3 sm:grid-cols-3" aria-label="治理概览" data-testid="admin-overview">
          <div className="oc-card px-4 py-3">
            <div className="text-2xs text-fg-tertiary">MCP 连接</div>
            <div className="mt-1 text-lg font-semibold" data-testid="admin-mcp-connections">{connections === null ? "—" : connections}</div>
          </div>
          <div className="oc-card px-4 py-3">
            <div className="text-2xs text-fg-tertiary">Deployment</div>
            <div className="mt-1 text-lg font-semibold" data-testid="admin-deployments">{deployments === null ? "—" : deployments}</div>
          </div>
          <div className="oc-card px-4 py-3">
            <div className="text-2xs text-fg-tertiary">运行中</div>
            <div className="mt-1 text-lg font-semibold" data-testid="admin-running">{running === null ? "—" : running}</div>
          </div>
        </section>

        <section className="mt-6 grid gap-4 md:grid-cols-2" aria-label="治理入口">
          {SECTIONS.map((section) => (
            <section key={section.title} className="oc-card p-5" data-testid="admin-section">
              <h2 className="text-md font-semibold">{section.title}</h2>
              <p className="mt-2 text-sm leading-relaxed text-fg-secondary">{section.description}</p>
              <ul className="mt-4 flex flex-wrap gap-2">
                {section.links.map((link) => (
                  <li key={link.href}>
                    <Link href={link.href} className="oc-btn oc-btn-sm" data-testid={`admin-link-${link.href.replace(/\//g, "-")}`}>
                      {link.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </section>

        <section className="oc-card mt-4 px-5 py-4" data-testid="admin-boundary-note">
          <div className="text-sm font-medium">P0 边界</div>
          <p className="mt-1 text-sm text-fg-secondary">
            App 构建与发布、MCP 工具审批、FileSpace 上传、跨端同步与军团编排都不在 P0 写入口内，相关入口只读或标记为 P1。
          </p>
        </section>
      </div>
    </AppShell>
  );
}
