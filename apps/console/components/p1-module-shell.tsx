"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { AppShell } from "@/components/app-shell";
import { Banner } from "@/components/ui";

interface P1ModuleShellProps {
  testId: string;
  eyebrow: string;
  title: string;
  summary: string;
  scope: string;
  dependencies: readonly string[];
}

/**
 * Navigable P0 placeholder for a v3.1 module whose write workflow is planned for
 * P1. It intentionally contains no create, edit or execution controls.
 */
export function P1ModuleShell({ testId, eyebrow, title, summary, scope, dependencies }: P1ModuleShellProps) {
  return (
    <AppShell>
      <div className="oc-page" data-testid={testId}>
        <div className="oc-page-header">
          <div>
            <div className="oc-eyebrow">{eyebrow}</div>
            <h1 className="oc-title">{title}</h1>
            <p className="oc-subtitle">{summary}</p>
          </div>
          <span className="oc-badge oc-badge-primary" data-testid="p1-planning-badge">P1 规划</span>
        </div>

        <div className="mt-6">
          <Banner tone="info" testId="p1-readonly-banner">
            当前为 P0 只读空态壳，仅展示模块边界与规划信息；创建、配置和执行能力将在 P1 开放。
          </Banner>
        </div>

        <div className="mt-6 grid gap-4 lg:grid-cols-3">
          <section className="oc-card p-5 lg:col-span-2">
            <h2 className="text-md font-semibold">规划范围</h2>
            <p className="mt-2 text-sm leading-relaxed text-fg-secondary">{scope}</p>
          </section>
          <section className="oc-card p-5" data-testid="p1-dependencies">
            <h2 className="text-md font-semibold">依赖项</h2>
            <ul className="mt-3 space-y-2 text-sm text-fg-secondary">
              {dependencies.map((dependency) => (
                <li key={dependency} className="flex items-start gap-2">
                  <span aria-hidden="true" className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: "var(--oc-primary)" }} />
                  <span>{dependency}</span>
                </li>
              ))}
            </ul>
          </section>
        </div>

        <section className="oc-card mt-4 px-5 py-4" data-testid="p1-readonly-boundary">
          <div className="text-sm font-medium">P0 边界</div>
          <p className="mt-1 text-sm text-fg-secondary">
            本页不提供写入口，不加载示例业务对象，也不承诺未冻结的 v3 业务闭环。
          </p>
        </section>
      </div>
    </AppShell>
  );
}
