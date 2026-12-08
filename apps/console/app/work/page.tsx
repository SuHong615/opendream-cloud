"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { Banner, EmptyState, ErrorState, Skeleton } from "@/components/ui";
import { ApiError, api } from "@/lib/api";
import type { AppCenterApp, TaskSummary } from "@/lib/app-deployment-types";

const ENTRIES = [
  {
    href: "/apps",
    eyebrow: "Work · App Center",
    title: "应用中心",
    description: "使用组织发布的 Agent App 与 Workflow App，发起 Task 并查看 Run 结果。",
  },
  {
    href: "/workspaces",
    eyebrow: "Work · Workspace",
    title: "我的工作区",
    description: "进入受权益与配额约束的云端工作区；空闲会自动休眠，常开占用配额。",
  },
  {
    href: "/employees",
    eyebrow: "Work · Digital Employee",
    title: "数字员工",
    description: "按角色职责与技能组合组织的执行单元；P0 只展示规划边界。",
  },
  {
    href: "/legions",
    eyebrow: "Work · Digital Legion",
    title: "数字军团",
    description: "多数字员工协同的组织形态；P0 只展示规划边界。",
  },
] as const;

export default function WorkPage() {
  const [apps, setApps] = useState<AppCenterApp[]>([]);
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [appsResponse, tasksResponse] = await Promise.all([
        api.listAppCenterApps(),
        api.listTasks().catch(() => ({ items: [] as TaskSummary[] })),
      ]);
      setApps(appsResponse.items);
      setTasks(tasksResponse.items);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setApps([]);
      setError(
        err instanceof ApiError
          ? { message: err.message, requestId: err.requestId }
          : { message: "应用列表加载失败，请稍后重试。" },
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <AppShell>
      <div className="oc-page" data-testid="work-page">
        <div className="oc-page-header">
          <div>
            <div className="oc-eyebrow">Work</div>
            <h1 className="oc-title">工作</h1>
            <p className="oc-subtitle">
              从应用中心发起工作、进入工作区、发现数字员工与军团；P0 所有入口只读，真实写入能力随 P1 开放。
            </p>
          </div>
          <span className="oc-badge oc-badge-primary" data-testid="work-stage-badge">P0 只读</span>
        </div>

        <Banner tone="info" testId="work-readonly-banner">
          Work 是 P0 的真实工作入口：应用、任务与工作区已经受身份、Team、权益与配额约束；构建、发布与军团编排属于 P1。
        </Banner>

        <section className="mt-6 grid gap-4 md:grid-cols-2" aria-label="Work 入口">
          {ENTRIES.map((entry) => (
            <Link key={entry.href} href={entry.href} className="oc-card block p-5 transition-colors hover:bg-hover" data-testid={`work-entry-${entry.href.replace("/", "")}`}>
              <div className="text-2xs font-medium tracking-wider text-fg-tertiary">{entry.eyebrow}</div>
              <h2 className="mt-1 text-md font-semibold">{entry.title}</h2>
              <p className="mt-2 text-sm leading-relaxed text-fg-secondary">{entry.description}</p>
            </Link>
          ))}
        </section>

        <section className="mt-8" aria-labelledby="work-tasks-heading">
          <h2 id="work-tasks-heading" className="text-md font-semibold">最近的任务</h2>
          {tasks.length === 0 ? (
            <div className="mt-4">
              <EmptyState
                title="还没有任务"
                description="从应用中心发起的工作会出现在这里；发起入口随 P1 开放，当前只读。"
                testId="work-tasks-empty"
              />
            </div>
          ) : (
            <ul className="mt-4 space-y-2" aria-label="最近任务">
              {tasks.slice(0, 6).map((task) => (
                <li key={task.id} className="oc-card flex items-center justify-between gap-3 px-4 py-3" data-testid="work-task-row">
                  <div className="min-w-0">
                    <div className="font-mono text-xs text-fg-tertiary">{task.id.slice(0, 8)}</div>
                    <div className="mt-0.5 truncate text-sm text-fg-secondary">
                      app {String(task.app_id ?? "").slice(0, 8)} · release {String(task.release_id ?? "").slice(0, 8)}
                    </div>
                  </div>
                  <span className="oc-badge">{task.state}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="mt-8" aria-labelledby="work-apps-heading">
          <div className="flex items-center justify-between gap-3">
            <h2 id="work-apps-heading" className="text-md font-semibold">最近的应用</h2>
            <Link href="/apps" className="text-sm text-primary hover:underline">查看全部</Link>
          </div>

          {error && (
            <div className="mt-4">
              <ErrorState title="应用列表加载失败" description={error.message} requestId={error.requestId} onRetry={() => void load()} testId="work-apps-error" />
            </div>
          )}

          {loading && !apps.length ? (
            <div className="mt-4 grid gap-4 md:grid-cols-2" data-testid="work-apps-loading">
              <Skeleton lines={3} />
              <Skeleton lines={3} />
            </div>
          ) : !loading && !error && apps.length === 0 ? (
            <div className="mt-4">
              <EmptyState title="暂无可用应用" description="当前组织还没有已发布应用；应用中心只展示真实数据，不加载示例。" testId="work-apps-empty" />
            </div>
          ) : !error ? (
            <ul className="mt-4 grid gap-4 md:grid-cols-2" aria-label="最近应用">
              {apps.slice(0, 4).map((app) => (
                <li key={app.id} className="oc-card p-5" data-testid="work-app-row">
                  <div className="flex items-start justify-between gap-3">
                    <h3 className="truncate text-sm font-semibold">{app.name}</h3>
                    <span className="oc-badge">{app.status}</span>
                  </div>
                  <p className="mt-2 line-clamp-2 text-sm text-fg-secondary">{app.description || "暂无描述"}</p>
                  <Link href={`/apps/${app.id}`} className="mt-3 inline-block text-sm text-primary hover:underline">查看应用</Link>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      </div>
    </AppShell>
  );
}
