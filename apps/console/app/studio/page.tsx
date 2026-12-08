"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { Banner, EmptyState, ErrorState, Skeleton } from "@/components/ui";
import { ApiError, api } from "@/lib/api";
import type { DeploymentRecord, RuntimeProfileSummary } from "@/lib/app-deployment-types";

const ENTRIES = [
  {
    href: "/workspaces",
    title: "我的工作区",
    description: "4C8G 云端 opencode 工作区，受工作区权益与配额约束。",
  },
  {
    href: "/apps",
    title: "应用与发布",
    description: "查看组织应用、Release 与可见范围；创建与发布属于 P1。",
  },
  {
    href: "/skills",
    title: "能力目录",
    description: "可复用的 Skill / 工具与授权范围。",
  },
] as const;

export default function StudioPage() {
  const [deployments, setDeployments] = useState<DeploymentRecord[]>([]);
  const [profiles, setProfiles] = useState<RuntimeProfileSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [deploymentsResponse, profilesResponse] = await Promise.all([
        api.listDeployments(),
        api.listRuntimeProfiles().catch(() => ({ items: [] as RuntimeProfileSummary[] })),
      ]);
      setDeployments(deploymentsResponse.items);
      setProfiles(profilesResponse.items);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setDeployments([]);
      setError(
        err instanceof ApiError
          ? { message: err.message, requestId: err.requestId }
          : { message: "运行面加载失败，请稍后重试。" },
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const running = deployments.filter((item) => item.status === "running").length;
  const sharedProfiles = profiles.filter((item) => item.mode === "shared").length;
  const dedicatedProfiles = profiles.filter((item) => item.mode === "dedicated").length;

  return (
    <AppShell>
      <div className="oc-page" data-testid="studio-page">
        <div className="oc-page-header">
          <div>
            <div className="oc-eyebrow">Studio</div>
            <h1 className="oc-title">构建</h1>
            <p className="oc-subtitle">
              Builder 在这里组织 Agent、Workflow 与可复用能力，并按 Release → Deployment 交付；P0 只读查看契约与运行态。
            </p>
          </div>
          <span className="oc-badge oc-badge-primary" data-testid="studio-stage-badge">P0 只读</span>
        </div>

        <Banner tone="info" testId="studio-readonly-banner">
          P0 已交付应用/发布/运行的控制面契约；构建器、发布审批与热修属于 P1，本页不提供写入口。
        </Banner>

        <section className="mt-6 grid gap-4 md:grid-cols-3" aria-label="Studio 入口">
          {ENTRIES.map((entry) => (
            <Link key={entry.href} href={entry.href} className="oc-card block p-5 transition-colors hover:bg-hover" data-testid={`studio-entry-${entry.href.replace("/", "")}`}>
              <h2 className="text-md font-semibold">{entry.title}</h2>
              <p className="mt-2 text-sm leading-relaxed text-fg-secondary">{entry.description}</p>
            </Link>
          ))}
        </section>

        <section className="mt-8" aria-labelledby="studio-deployments-heading">
          <div className="flex items-center justify-between gap-3">
            <h2 id="studio-deployments-heading" className="text-md font-semibold">运行面</h2>
            <Link href="/deployments" className="text-sm text-primary hover:underline">查看全部</Link>
          </div>
          <p className="mt-1 text-sm text-fg-secondary">
            共 {deployments.length} 个 Deployment，其中 {running} 个运行中；RuntimeProfile {profiles.length} 个（shared {sharedProfiles} / dedicated {dedicatedProfiles}）。
          </p>

          {error && (
            <div className="mt-4">
              <ErrorState title="运行面加载失败" description={error.message} requestId={error.requestId} onRetry={() => void load()} testId="studio-deployments-error" />
            </div>
          )}

          {loading && !deployments.length ? (
            <div className="mt-4">
              <Skeleton lines={3} />
            </div>
          ) : !loading && !error && deployments.length === 0 ? (
            <div className="mt-4">
              <EmptyState title="暂无 Deployment" description="当前组织还没有部署运行；创建部署在 P1 开放。" testId="studio-deployments-empty" />
            </div>
          ) : !error ? (
            <ul className="mt-4 grid gap-3 md:grid-cols-2" aria-label="最近部署">
              {deployments.slice(0, 4).map((item) => (
                <li key={item.id} className="oc-card p-4" data-testid="studio-deployment-row">
                  <div className="flex items-center justify-between gap-3">
                    <span className="truncate font-mono text-xs text-fg-tertiary">{item.id.slice(0, 8)}</span>
                    <span className="oc-badge">{item.status}</span>
                  </div>
                  <div className="mt-2 text-sm text-fg-secondary">{item.mode} · release {String(item.release_id).slice(0, 8)}</div>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      </div>
    </AppShell>
  );
}
