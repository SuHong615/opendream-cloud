"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { useCallback, useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { EmptyState, ErrorState, Skeleton } from "@/components/ui";
import { ApiError, api, relativeTime } from "@/lib/api";
import type { AppCenterApp } from "@/lib/app-deployment-types";

const STATUS_LABEL: Record<string, string> = {
  draft: "草稿",
  building: "构建中",
  testing: "测试中",
  released: "已发布",
  live: "运行中",
  suspended: "已暂停",
  retired: "已退役",
};

export default function AppsPage() {
  const [apps, setApps] = useState<AppCenterApp[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await api.listAppCenterApps();
      setApps(response.items);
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

  useEffect(() => { void load(); }, [load]);

  return (
    <AppShell>
      <div className="oc-page" data-testid="apps-page">
        <div className="oc-page-header">
          <div>
            <div className="oc-eyebrow">Work · App Center</div>
            <h1 className="oc-title">应用中心</h1>
            <p className="oc-subtitle">
              只读查看由 M4b2a 真实 API 返回的组织应用；创建、发布与运行管理将在 P1 规划。
            </p>
          </div>
          <span className="oc-badge oc-badge-primary" data-testid="p1-planning-badge">P1 规划</span>
        </div>

        {error && (
          <div className="mt-6">
            <ErrorState
              title="应用列表加载失败"
              description={error.message}
              requestId={error.requestId}
              onRetry={() => void load()}
              testId="apps-error"
            />
          </div>
        )}

        {loading && !apps.length ? (
          <div className="mt-6 grid gap-4 lg:grid-cols-2" data-testid="apps-loading">
            <Skeleton lines={4} />
            <Skeleton lines={4} />
          </div>
        ) : !loading && !error && apps.length === 0 ? (
          <div className="mt-8">
            <EmptyState
              title="暂无应用"
              description="当前组织还没有可展示的应用。创建、发布与协作将按 P1 规划开放。"
              testId="apps-empty"
            />
          </div>
        ) : !error && apps.length > 0 ? (
          <section className="mt-6 grid gap-4 lg:grid-cols-2" aria-label="应用列表">
            {apps.map((app) => (
              <article key={app.id} className="oc-card p-5" data-testid="app-row">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="truncate text-md font-semibold">{app.name}</h2>
                    <div className="mt-1 font-mono text-xs text-fg-tertiary">{app.slug} · {app.id.slice(0, 8)}</div>
                  </div>
                  <span className="oc-badge">{STATUS_LABEL[app.status] ?? app.status}</span>
                </div>
                <p className="mt-3 min-h-10 text-sm text-fg-secondary">{app.description || "暂无描述"}</p>
                <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
                  <div><dt className="text-2xs text-fg-tertiary">可见范围</dt><dd className="mt-0.5 font-medium">{app.visibility}</dd></div>
                  <div><dt className="text-2xs text-fg-tertiary">最近更新</dt><dd className="mt-0.5 font-medium">{relativeTime(app.updated_at || app.created_at || new Date().toISOString())}</dd></div>
                </dl>
              </article>
            ))}
          </section>
        ) : null}

        <section className="oc-card mt-6 px-5 py-4" data-testid="apps-readonly-note">
          <div className="text-sm font-medium">只读视图</div>
          <p className="mt-1 text-sm text-fg-secondary">P0 阶段不提供创建、编辑、发布或删除入口；完整应用闭环将在 P1 评审后开放。</p>
        </section>
      </div>
    </AppShell>
  );
}
