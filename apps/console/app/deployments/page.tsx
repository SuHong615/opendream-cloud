"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { useCallback, useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { EmptyState, ErrorState, Skeleton } from "@/components/ui";
import { ApiError, api, relativeTime } from "@/lib/api";
import type { DeploymentRecord } from "@/lib/app-deployment-types";

const STATUS_LABEL: Record<string, string> = {
  provisioning: "部署中",
  running: "运行中",
  paused: "已暂停",
  failed: "失败",
  stopped: "已停止",
  deleting: "删除中",
  deleted: "已删除",
};

export default function DeploymentsPage() {
  const [deployments, setDeployments] = useState<DeploymentRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await api.listDeployments();
      setDeployments(response.items);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setDeployments([]);
      setError(
        err instanceof ApiError
          ? { message: err.message, requestId: err.requestId }
          : { message: "部署列表加载失败，请稍后重试。" },
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  return (
    <AppShell>
      <div className="oc-page" data-testid="deployments-page">
        <div className="oc-page-header">
          <div>
            <div className="oc-eyebrow">Admin · Runtime</div>
            <h1 className="oc-title">运行面</h1>
            <p className="oc-subtitle">
              只读查看 M4b2a 的真实部署记录；启动、停止、扩容与回滚操作将在 P1 规划。
            </p>
          </div>
          <span className="oc-badge oc-badge-primary" data-testid="p1-planning-badge">P1 规划</span>
        </div>

        {error && (
          <div className="mt-6">
            <ErrorState
              title="部署列表加载失败"
              description={error.message}
              requestId={error.requestId}
              onRetry={() => void load()}
              testId="deployments-error"
            />
          </div>
        )}

        {loading && !deployments.length ? (
          <div className="mt-6 grid gap-4 lg:grid-cols-2" data-testid="deployments-loading">
            <Skeleton lines={4} />
            <Skeleton lines={4} />
          </div>
        ) : !loading && !error && deployments.length === 0 ? (
          <div className="mt-8">
            <EmptyState
              title="暂无部署"
              description="当前组织还没有可展示的部署记录。运行生命周期管理将按 P1 规划开放。"
              testId="deployments-empty"
            />
          </div>
        ) : !error && deployments.length > 0 ? (
          <section className="mt-6 grid gap-4 lg:grid-cols-2" aria-label="部署列表">
            {deployments.map((deployment) => (
              <article key={deployment.id} className="oc-card p-5" data-testid="deployment-row">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="truncate text-md font-semibold">{deployment.app_name}</h2>
                    <div className="mt-1 font-mono text-xs text-fg-tertiary">release v{deployment.release_version} · {deployment.id.slice(0, 8)}</div>
                  </div>
                  <span className="oc-badge">{STATUS_LABEL[deployment.status] ?? deployment.status}</span>
                </div>
                <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
                  <div><dt className="text-2xs text-fg-tertiary">运行配置</dt><dd className="mt-0.5 font-medium">{deployment.runtime_profile_name}</dd></div>
                  <div><dt className="text-2xs text-fg-tertiary">模式</dt><dd className="mt-0.5 font-medium">{deployment.mode}</dd></div>
                  <div><dt className="text-2xs text-fg-tertiary">访问地址</dt><dd className="mt-0.5 truncate font-medium">{deployment.url || "未分配"}</dd></div>
                  <div><dt className="text-2xs text-fg-tertiary">最近更新</dt><dd className="mt-0.5 font-medium">{relativeTime(deployment.updated_at || deployment.created_at || new Date().toISOString())}</dd></div>
                </dl>
                {deployment.failure_reason && <p className="mt-3 text-xs" style={{ color: "var(--oc-danger-text)" }}>失败原因：{deployment.failure_reason}</p>}
              </article>
            ))}
          </section>
        ) : null}

        <section className="oc-card mt-6 px-5 py-4" data-testid="deployments-readonly-note">
          <div className="text-sm font-medium">只读视图</div>
          <p className="mt-1 text-sm text-fg-secondary">P0 阶段不提供启动、停止、扩容、回滚或删除入口；运行生命周期闭环将在 P1 评审后开放。</p>
        </section>
      </div>
    </AppShell>
  );
}
