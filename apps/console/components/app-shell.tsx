"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { ROLE_LABEL } from "@opendream-cloud/shared/permissions";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { EmptyState, ErrorState } from "@/components/ui";
import { ApiError, api } from "@/lib/api";
import {
  visibleNavigation,
  visibleNavigationGroups,
  type NavIcon,
  type NavItem,
} from "@/lib/navigation";
import { isP0Mode, isP0PathAllowed } from "@/lib/p0";
import type { Me } from "@/lib/types";

function Svg({ children, size = 17 }: { children: ReactNode; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

const NAV_ICONS: Record<NavIcon, ReactNode> = {
  apps: <Svg><path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h4A1.5 1.5 0 0 1 11 5.5v4A1.5 1.5 0 0 1 9.5 11h-4A1.5 1.5 0 0 1 4 9.5v-4z" /><path d="M13 5.5A1.5 1.5 0 0 1 14.5 4h4A1.5 1.5 0 0 1 20 5.5v4a1.5 1.5 0 0 1-1.5 1.5h-4A1.5 1.5 0 0 1 13 9.5v-4z" /><path d="M4 14.5A1.5 1.5 0 0 1 5.5 13h4a1.5 1.5 0 0 1 1.5 1.5v4A1.5 1.5 0 0 1 9.5 20h-4A1.5 1.5 0 0 1 4 18.5v-4z" /><path d="M16 13v7M12.5 16.5h7" /></Svg>,
  employees: <Svg><circle cx="9" cy="8" r="3" /><path d="M3 20c.6-3.2 3-5 6-5s5.4 1.8 6 5" /><path d="M17 8l.8 2.2L20 11l-2.2.8L17 14l-.8-2.2L14 11l2.2-.8L17 8z" /></Svg>,
  legions: <Svg><circle cx="7" cy="7" r="2.5" /><circle cx="17" cy="7" r="2.5" /><circle cx="12" cy="17" r="2.5" /><path d="M9.5 7h5M8.5 9.2l2.2 5.4M15.5 9.2l-2.2 5.4" /></Svg>,
  mcp: <Svg><path d="M8 4v5M16 4v5M6 9h12v3a6 6 0 0 1-12 0V9z" /><path d="M12 18v3" /></Svg>,
  files: <Svg><path d="M4 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7z" /><path d="M8 13h8M8 16h5" /></Svg>,
  deployments: <Svg><rect x="4" y="4" width="16" height="6" rx="2" /><rect x="4" y="14" width="16" height="6" rx="2" /><path d="M8 7h.01M8 17h.01M12 7h4M12 17h4" /></Svg>,
  workspaces: <Svg><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></Svg>,
  org: <Svg><circle cx="9" cy="8" r="3" /><path d="M3 20c.6-3.2 3-5 6-5s5.4 1.8 6 5" /><path d="M16 8.5a2.5 2.5 0 1 0 0-5M18 20c-.2-2.2-1-3.7-2.4-4.6" /></Svg>,
  models: <Svg><rect x="6" y="6" width="12" height="12" rx="2" /><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" /></Svg>,
  skills: <Svg><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" /><path d="M18.5 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8z" /></Svg>,
  audit: <Svg><path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3z" /><path d="M9 12l2 2 4-4" /></Svg>,
  onboarding: <Svg><path d="M5 4h14v16H5z" /><path d="M8 8h8M8 12h8M8 16h5" /></Svg>,
};

function currentNav(pathname: string, items: readonly NavItem[]): NavItem | undefined {
  return items.find((item) => pathname === item.href || pathname.startsWith(`${item.href}/`));
}

function initials(name: string): string {
  return Array.from(name.trim())[0]?.toUpperCase() || "?";
}

function roleLabel(role: string): string {
  return ROLE_LABEL[role as keyof typeof ROLE_LABEL] ?? role;
}

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "forbidden" | "error">("loading");
  const [loadError, setLoadError] = useState<{ message: string; requestId?: string } | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [switching, setSwitching] = useState(false);
  const visibleNav = me ? visibleNavigation(me.permissions) : [];
  const visibleNavGroups = me ? visibleNavigationGroups(me.permissions) : [];
  const current = currentNav(pathname, visibleNav);
  const frozen = isP0Mode() && !isP0PathAllowed(pathname);

  const loadIdentity = useCallback(async () => {
    setPhase("loading");
    setLoadError(null);
    try {
      const next = await api.me();
      setMe(next);
      setPhase("ready");
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        setPhase("forbidden");
        const here = window.location.pathname + window.location.search;
        router.replace(`/login?return_to=${encodeURIComponent(here)}`);
        return;
      }
      if (error instanceof ApiError && error.status === 403) {
        setPhase("forbidden");
        return;
      }
      setLoadError(error instanceof ApiError ? { message: error.message, requestId: error.requestId } : { message: "无法加载当前身份，请重试" });
      setPhase("error");
    }
  }, [router]);

  useEffect(() => { void loadIdentity(); }, [loadIdentity]);

  useEffect(() => {
    const stored = window.localStorage.getItem("oc.theme");
    const prefers = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
    const next = stored === "dark" || (!stored && prefers) ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", next);
    setTheme(next);
  }, []);

  useEffect(() => { setMobileOpen(false); }, [pathname]);

  function toggleTheme() {
    const next = theme === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    window.localStorage.setItem("oc.theme", next);
    setTheme(next);
  }

  async function switchOrganization(orgId: string) {
    if (!me || orgId === me.active_org.id) return;
    setSwitching(true);
    try {
      await api.switchOrg(orgId);
      setMe(await api.me());
      router.refresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) {
        setPhase("forbidden");
        return;
      }
      setLoadError(error instanceof ApiError ? { message: error.message, requestId: error.requestId } : { message: "切换组织失败，请重试" });
      setPhase("error");
    } finally {
      setSwitching(false);
    }
  }

  async function logout() {
    try { await api.logout(); } finally { router.replace("/login"); }
  }

  if (phase === "loading") {
    return <div className="grid min-h-screen place-items-center text-sm text-fg-secondary" role="status">正在加载当前身份…</div>;
  }

  if (phase === "forbidden") {
    return (
      <div className="grid min-h-screen place-items-center px-6" data-testid="shell-forbidden">
        <div className="oc-card max-w-md p-8 text-center">
          <div className="text-lg font-semibold">无权访问控制台</div>
          <p className="mt-2 text-sm text-fg-secondary">当前账号没有此组织的访问权限。请联系组织管理员，或返回登录页切换账号。</p>
          <Link href="/login" className="oc-btn oc-btn-primary mt-5">返回登录</Link>
        </div>
      </div>
    );
  }

  if (phase === "error") {
    return (
      <div className="mx-auto grid min-h-screen max-w-xl place-items-center px-6" data-testid="shell-error">
        <ErrorState title="无法加载当前身份" description={loadError?.message ?? "控制面暂不可达，请稍后重试。"} requestId={loadError?.requestId} onRetry={() => void loadIdentity()} testId="shell-error-state" />
      </div>
    );
  }
  if (!me) return null;

  const userInitial = initials(me.user.display_name || me.user.email);
  const sidebar = (
    <div className="flex h-full flex-col">
      <div className="flex h-16 items-center gap-2.5 px-4">
        <span aria-hidden="true" className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px] text-sm font-bold text-white shadow-sm" style={{ background: "linear-gradient(135deg, #2563eb, #7a5af8)" }}>OD</span>
        {!collapsed && <div className="min-w-0"><div className="truncate text-sm font-semibold">OpenDream Cloud</div><div className="truncate text-2xs text-fg-tertiary">企业 AI 工程平台</div></div>}
      </div>

      {!collapsed && (
        <div className="mx-3 mb-2 rounded-lg border px-3 py-2" style={{ borderColor: "var(--oc-border)", background: "var(--oc-surface)" }}>
          <div className="text-2xs text-fg-tertiary">当前组织</div>
          <div className="mt-0.5 flex items-center justify-between gap-2">
            <span className="truncate text-sm font-medium" data-testid="org-name">{me.active_org.name}</span>
            <span className="oc-badge oc-badge-primary" data-testid="active-role">{roleLabel(me.active_role || me.active_org.role)}</span>
          </div>
        </div>
      )}

      <nav className="oc-scroll flex-1 overflow-y-auto px-2 pb-4" aria-label="主导航">
        {visibleNavGroups.map((group) => (
          <section key={group.id} className="pt-2" data-testid={`nav-group-${group.id}`}>
            <div className="px-3 pb-1.5 text-2xs font-semibold tracking-wider text-fg-tertiary">
              {collapsed ? <span aria-hidden="true">•</span> : group.label}
            </div>
            <ul className="space-y-0.5">
              {group.items.map((item) => {
                const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
                return (
                  <li key={item.href}>
                    <Link href={item.href} aria-current={active ? "page" : undefined} data-testid={`nav-${item.href.replace("/", "")}`} title={collapsed ? item.label : undefined} className={`group relative flex h-9 items-center gap-2.5 rounded-lg px-3 text-sm transition-colors ${active ? "font-medium text-primary" : "text-fg-secondary hover:bg-hover hover:text-fg"}`} style={active ? { background: "var(--oc-primary-subtle)" } : undefined}>
                      {active && <span aria-hidden="true" className="absolute left-0 top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r" style={{ background: "var(--oc-primary)" }} />}
                      <span className={active ? "text-primary" : "text-fg-tertiary group-hover:text-fg-secondary"}>{NAV_ICONS[item.icon]}</span>
                      {!collapsed && <span className="truncate">{item.label}</span>}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </nav>

      <div className="border-t p-3" style={{ borderColor: "var(--oc-border)" }}>
        <div className="flex items-center gap-2.5 rounded-lg px-1 py-1">
          <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-xs font-semibold" style={{ background: "var(--oc-primary-subtle)", color: "var(--oc-primary)" }} data-testid="user-avatar">{userInitial}</div>
          {!collapsed && <div className="min-w-0 flex-1"><div className="truncate text-sm font-medium" data-testid="user-name">{me.user.display_name || me.user.email}</div><div className="truncate text-2xs text-fg-tertiary" data-testid="user-email">{me.user.email}</div></div>}
          {!collapsed && <button type="button" className="oc-icon-btn" onClick={toggleTheme} aria-label="切换明暗主题" data-testid="theme-toggle" title="切换明暗主题">{theme === "dark" ? "☀" : "☾"}</button>}
        </div>
        {collapsed && <button type="button" className="oc-icon-btn mx-auto mt-1" onClick={toggleTheme} aria-label="切换明暗主题" data-testid="theme-toggle">{theme === "dark" ? "☀" : "☾"}</button>}
        <div className="mt-2 flex gap-1.5">
          <button type="button" className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg text-xs text-fg-tertiary hover:bg-hover" onClick={() => setCollapsed((value) => !value)} aria-label={collapsed ? "展开侧栏" : "折叠侧栏"} data-testid="sidebar-collapse"><span aria-hidden="true">{collapsed ? "»" : "«"}</span>{!collapsed && "折叠侧栏"}</button>
          {!collapsed && <button type="button" className="h-8 rounded-lg px-2 text-xs text-fg-tertiary hover:bg-hover" onClick={() => void logout()}>退出</button>}
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen">
      <a href="#main" className="oc-skip">跳到主内容</a>
      <aside data-testid="sidebar" className={`sticky top-0 hidden h-screen shrink-0 border-r bg-surface transition-[width] duration-200 md:flex md:flex-col ${collapsed ? "w-[72px]" : "w-[248px]"}`} style={{ borderColor: "var(--oc-border)" }}>{sidebar}</aside>
      {mobileOpen && <div className="fixed inset-0 z-40 md:hidden"><button type="button" aria-label="关闭导航" className="absolute inset-0 bg-black/45" onClick={() => setMobileOpen(false)} /><aside className="relative h-full w-[270px] border-r bg-surface" style={{ borderColor: "var(--oc-border)" }}>{sidebar}</aside></div>}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-16 items-center gap-3 border-b bg-surface/95 px-4 backdrop-blur md:px-8" style={{ borderColor: "var(--oc-border)" }}>
          <button type="button" className="oc-icon-btn md:hidden" onClick={() => setMobileOpen(true)} aria-label="打开导航">☰</button>
          <div className="min-w-0"><div className="text-2xs text-fg-tertiary">控制台</div><div className="truncate text-sm font-medium">{current?.label ?? "OpenDream Cloud"}</div></div>
          <nav aria-label="前门" className="ml-3 hidden items-center gap-1 lg:flex" data-testid="front-doors">
            {([
              { href: "/work", label: "Work" },
              { href: "/studio", label: "Studio" },
              { href: "/admin", label: "Admin" },
              { href: "/library", label: "Library" },
            ] as const).map((door) => {
              const active = pathname === door.href || pathname.startsWith(`${door.href}/`);
              return (
                <Link
                  key={door.href}
                  href={door.href}
                  aria-current={active ? "page" : undefined}
                  data-testid={`front-door-${door.href.replace("/", "")}`}
                  className={`rounded-lg px-2.5 py-1 text-xs transition-colors ${active ? "font-semibold text-primary" : "text-fg-secondary hover:bg-hover hover:text-fg"}`}
                  style={active ? { background: "var(--oc-primary-subtle)" } : undefined}
                >
                  {door.label}
                </Link>
              );
            })}
          </nav>
          <div className="flex-1" />
          <label className="sr-only" htmlFor="org-switcher">切换组织</label>
          <select id="org-switcher" className="oc-input h-8 max-w-[190px] py-1 text-xs" value={me.active_org.id} onChange={(event) => void switchOrganization(event.target.value)} disabled={switching || me.orgs.length < 2} data-testid="organization-switcher">
            {me.orgs.map((org) => <option key={org.id} value={org.id}>{org.name}</option>)}
          </select>
          <span className="hidden rounded-full border px-2.5 py-1 text-2xs text-fg-secondary sm:inline-flex" style={{ borderColor: "var(--oc-border)" }} data-testid="active-plan">{me.active_org.plan || "未设置套餐"}</span>
          <div className="grid h-9 w-9 place-items-center rounded-full text-xs font-semibold" style={{ background: "var(--oc-primary-subtle)", color: "var(--oc-primary)" }} title={me.user.display_name || me.user.email} data-testid="header-user-avatar">{userInitial}</div>
        </header>
        <main id="main" className="mx-auto w-full max-w-[1400px] flex-1 px-4 py-6 md:px-8 md:py-8">
          {loadError && <div className="mb-5"><ErrorState description={loadError.message} requestId={loadError.requestId} onRetry={() => void loadIdentity()} testId="shell-inline-error" /></div>}
          {frozen ? (
            <EmptyState
              title="当前模块已从 P0 生产导航冻结"
              description="该模块暂不在 P0 生产范围；现有数据不会展示，也不会提供写入入口。"
              testId="p0-frozen-module"
              action={<Link href="/workspaces" className="oc-btn mt-2">返回我的工作区</Link>}
            />
          ) : children}
        </main>
      </div>
    </div>
  );
}