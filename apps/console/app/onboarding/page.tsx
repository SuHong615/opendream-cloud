"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { Banner, ErrorState, Skeleton } from "@/components/ui";
import { ApiError, api } from "@/lib/api";
import type { IdpConfig, Me, OrgDomain, Team } from "@/lib/types";

type StepState = "done" | "pending" | "blocked" | "todo" | "unknown";

type Step = {
  key: string;
  title: string;
  description: string;
  href: string;
  state: StepState;
  detail: string;
};

const STATE_LABEL: Record<StepState, string> = {
  done: "已完成",
  pending: "待完成",
  blocked: "无权查看",
  todo: "待接入",
  unknown: "状态未知",
};

const STATE_STYLE: Record<StepState, { color: string; background: string }> = {
  done: { color: "var(--oc-success-text)", background: "var(--oc-success-subtle)" },
  pending: { color: "var(--oc-warning-text)", background: "var(--oc-warning-subtle)" },
  blocked: { color: "var(--oc-text-secondary)", background: "var(--oc-surface-hover)" },
  todo: { color: "var(--oc-info-text)", background: "var(--oc-info-subtle)" },
  unknown: { color: "var(--oc-danger-text)", background: "var(--oc-danger-subtle)" },
};

function reasonOf(error: unknown): StepState {
  if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return "blocked";
  return "unknown";
}

export default function OnboardingPage() {
  const [me, setMe] = useState<Me | null>(null);
  const [steps, setSteps] = useState<Step[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const identity = await api.me();
      setMe(identity);
      const orgId = identity.active_org.id;
      const [idpResult, domainsResult, teamsResult, membersResult, providersResult, auditResult] = await Promise.allSettled([
        api.getIdp(orgId),
        api.listDomains(orgId),
        api.listTeams(),
        api.listOrgMembersCurrent(),
        api.listModelProviders(),
        api.listAuditLogs({ limit: 1 }),
      ]);

      const idp = idpResult.status === "fulfilled" ? idpResult.value.idp : null;
      const domains: OrgDomain[] = domainsResult.status === "fulfilled" ? domainsResult.value.items : [];
      const teams: Team[] = teamsResult.status === "fulfilled" ? teamsResult.value.items : [];
      const memberCount = membersResult.status === "fulfilled" ? membersResult.value.items.length : null;
      const providerCount = providersResult.status === "fulfilled" ? providersResult.value.items.length : null;
      const auditOk = auditResult.status === "fulfilled";

      const verifiedDomains = domains.filter((domain) => domain.verified).length;
      const ssoState: StepState = idpResult.status !== "fulfilled" ? reasonOf(idpResult.reason) : idp ? "done" : "pending";
      const domainState: StepState = domainsResult.status !== "fulfilled" ? reasonOf(domainsResult.reason) : verifiedDomains > 0 ? "done" : "pending";
      const teamState: StepState = teamsResult.status !== "fulfilled" ? reasonOf(teamsResult.reason) : teams.length > 0 && (memberCount ?? 0) > 0 ? "done" : "pending";
      const modelState: StepState = providersResult.status !== "fulfilled" ? reasonOf(providersResult.reason) : (providerCount ?? 0) > 0 ? "done" : "pending";
      const auditState: StepState = auditOk ? "done" : reasonOf(auditResult.reason);

      setSteps([
        {
          key: "sso",
          title: "1. SSO 配置",
          description: "配置 OIDC issuer、client 与 JIT 策略。",
          href: "/org/identity",
          state: ssoState,
          detail: idp ? `Issuer: ${idp.issuer ?? "—"} · 客户端密钥${idp.has_client_secret ? "已配置" : "未配置"}` : ssoState === "pending" ? "尚未配置企业 IdP。" : "当前角色无权查看 IdP 配置。",
        },
        {
          key: "domain",
          title: "2. 域名验证",
          description: "通过 DNS TXT 验证企业邮箱域归属。",
          href: "/org/identity",
          state: domainState,
          detail: domainsResult.status !== "fulfilled" ? "当前角色无权查看域名。" : `${domains.length} 个域名，${verifiedDomains} 个已验证。`,
        },
        {
          key: "teams",
          title: "3. 团队与成员",
          description: "创建团队并邀请成员，确保工作区可归属。",
          href: "/org/teams",
          state: teamState,
          detail: teamsResult.status !== "fulfilled" ? "当前角色无权查看团队。" : `${teams.length} 个团队${memberCount === null ? "" : `，${memberCount} 名组织成员`}。`,
        },
        {
          key: "models",
          title: "4. 模型",
          description: "接入企业模型供应商并设置默认模型。",
          href: "/models",
          state: modelState,
          detail: providersResult.status !== "fulfilled" ? "当前角色无权查看模型供应商。" : `${providerCount ?? 0} 个模型供应商。`,
        },
        {
          key: "workspace-policy",
          title: "5. 工作区策略",
          description: "配额、镜像与资源策略。",
          href: "/workspaces",
          state: "todo",
          detail: "TODO：工作区策略查询/编辑 API 尚未提供；本步骤不展示虚构状态。",
        },
        {
          key: "audit",
          title: "6. 审计确认",
          description: "确认审计日志可查询，关键操作开始留痕。",
          href: "/audit",
          state: auditState,
          detail: auditOk ? "审计接口可访问；创建团队、SCIM 与越权拒绝等操作会写入审计。" : "当前角色无权访问审计日志。",
        },
      ]);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setError(err instanceof ApiError
        ? { message: err.message, requestId: err.requestId }
        : { message: "加载企业接入检查清单失败，请重试" });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  if (loading) {
    return <AppShell><div className="space-y-4" data-testid="onboarding-loading"><Skeleton lines={4} /><Skeleton lines={8} /></div></AppShell>;
  }
  if (error) {
    return <AppShell><ErrorState description={error.message} requestId={error.requestId} onRetry={() => void load()} testId="onboarding-error" /></AppShell>;
  }
  if (!me) {
    return <AppShell><div className="oc-page"><ErrorState description="当前账号没有可展示的组织。" onRetry={() => void load()} /></div></AppShell>;
  }

  const done = steps.filter((step) => step.state === "done").length;
  const actionable = steps.filter((step) => step.state !== "todo").length;

  return (
    <AppShell>
      <div className="oc-page" data-testid="onboarding-page">
        <div className="oc-page-header">
          <div>
            <div className="oc-eyebrow">企业接入</div>
            <h1 className="oc-title">企业接入检查清单</h1>
            <p className="oc-subtitle">按真实接口状态逐项确认；缺失接口明确标记 TODO，不生成示例状态。</p>
          </div>
          <Link href="/org" className="oc-btn">返回组织与团队</Link>
        </div>

        <section className="mt-6 grid gap-4 md:grid-cols-3" aria-label="接入概览">
          <div className="oc-card p-5"><div className="text-2xs text-fg-tertiary">已完成</div><div className="mt-1 text-lg font-semibold" data-testid="onboarding-done">{done} / {actionable}</div></div>
          <div className="oc-card p-5"><div className="text-2xs text-fg-tertiary">当前组织</div><div className="mt-1 truncate text-lg font-semibold" data-testid="onboarding-org">{me.active_org.name}</div></div>
          <div className="oc-card p-5"><div className="text-2xs text-fg-tertiary">当前角色</div><div className="mt-1 text-lg font-semibold" data-testid="onboarding-role">{me.active_role || me.active_org.role}</div></div>
        </section>

        <ol className="mt-6 space-y-4">
          {steps.map((step) => (
            <li key={step.key} className="oc-card p-5" data-testid={`onboarding-step-${step.key}`} data-state={step.state}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="font-semibold">{step.title}</h2>
                  <p className="mt-1 text-sm text-fg-secondary">{step.description}</p>
                  <p className="mt-2 text-xs text-fg-tertiary">{step.detail}</p>
                </div>
                <div className="flex items-center gap-2">
                  <span className="rounded-full px-2.5 py-1 text-xs font-medium" style={STATE_STYLE[step.state]} data-testid={`onboarding-state-${step.key}`}>{STATE_LABEL[step.state]}</span>
                  <Link href={step.href} className="oc-btn oc-btn-sm">前往处理</Link>
                </div>
              </div>
            </li>
          ))}
        </ol>

        <div className="mt-6">
          <Banner tone="info" testId="onboarding-evidence-note">
            本页只读取现有接口：SSO、域名、成员、模型供应商与审计。工作区策略接口尚未落地，因此保持 TODO，不以示例数据替代。
          </Banner>
        </div>
      </div>
    </AppShell>
  );
}