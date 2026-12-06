"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { Banner, Button, EmptyState, ErrorState, Skeleton } from "@/components/ui";
import { ApiError, api } from "@/lib/api";
import type { OrgMember, OrgQuota } from "@/lib/m5-types";
import type { Me, Team, TeamMember } from "@/lib/types";

const ROLE_LABEL: Record<string, string> = {
  org_admin: "组织管理员",
  team_admin: "团队管理员",
  builder: "构建者",
  operator: "运维",
  viewer: "查看者",
  auditor: "审计员",
};

type ToastItem = { id: number; tone: "ok" | "err"; message: string };
type TeamWithMembers = { team: Team; members: TeamMember[] };

function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : "操作失败，请重试";
}

export default function OrgPage() {
  const [me, setMe] = useState<Me | null>(null);
  const [quota, setQuota] = useState<OrgQuota | null>(null);
  const [members, setMembers] = useState<OrgMember[]>([]);
  const [teams, setTeams] = useState<TeamWithMembers[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("viewer");
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const toast = useCallback((message: string, tone: ToastItem["tone"] = "ok") => {
    const id = Date.now() + Math.random();
    setToasts((items) => [...items.slice(-2), { id, tone, message }]);
    window.setTimeout(() => setToasts((items) => items.filter((item) => item.id !== id)), 4000);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const identity = await api.me();
      const [memberResult, teamResult, quotaResult] = await Promise.allSettled([
        api.listOrgMembersCurrent(),
        api.listTeams(),
        api.getOrgQuotas(),
      ]);
      setMe(identity);
      if (memberResult.status === "fulfilled") setMembers(memberResult.value.items);
      else if (!(memberResult.reason instanceof ApiError && memberResult.reason.status === 401)) {
        throw memberResult.reason;
      }
      if (teamResult.status === "fulfilled") {
        const withMembers = await Promise.all(
          teamResult.value.items.map(async (team) => {
            try {
              const result = await api.listTeamMembers(team.id);
              return { team, members: result.items };
            } catch {
              return { team, members: [] };
            }
          }),
        );
        setTeams(withMembers);
      }
      if (quotaResult.status === "fulfilled") setQuota(quotaResult.value);
    } catch (loadFailure) {
      if (loadFailure instanceof ApiError && loadFailure.status === 401) return;
      setError(
        loadFailure instanceof ApiError
          ? { message: loadFailure.message, requestId: loadFailure.requestId }
          : { message: "加载组织信息失败，请重试" },
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const allowedRoles = me?.roles_allowed ?? [];
  const permissions = useMemo(() => new Set(me?.permissions ?? []), [me]);
  const canInvite = permissions.has("member.invite");
  const canAssignRole = permissions.has("role.assign");
  const canManageSecurity = me?.active_role === "org_admin" && permissions.has("scim.manage");

  useEffect(() => {
    if (allowedRoles.length && !allowedRoles.includes(inviteRole)) {
      setInviteRole(allowedRoles.includes("viewer") ? "viewer" : allowedRoles[0]);
    }
  }, [allowedRoles, inviteRole]);

  async function inviteMember() {
    setBusy("invite");
    setInviteError(null);
    try {
      await api.inviteOrgMember(inviteEmail, inviteRole);
      setInviteOpen(false);
      setInviteEmail("");
      setInviteRole(allowedRoles.includes("viewer") ? "viewer" : allowedRoles[0] ?? "viewer");
      await load();
      toast("邀请已提交；账号完成预配后将收到通知，系统不会发送密码。");
    } catch (err) {
      const message = errorMessage(err);
      setInviteError(message);
      toast(message, "err");
    } finally {
      setBusy(null);
    }
  }

  async function changeRole(member: OrgMember, role: string) {
    const memberId = member.member_id || member.id;
    setBusy(`role-${memberId}`);
    try {
      const updated = await api.updateOrgMemberRole(memberId, role);
      setMembers((items) => items.map((item) => item.id === member.id ? { ...item, ...updated, role } : item));
      toast(`角色已更新为${ROLE_LABEL[role] ?? role}。`);
    } catch (err) {
      toast(errorMessage(err), "err");
    } finally {
      setBusy(null);
    }
  }

  if (loading) {
    return <AppShell><div className="space-y-5" data-testid="org-loading"><Skeleton lines={4} /><Skeleton lines={6} /></div></AppShell>;
  }

  if (error) {
    return <AppShell><ErrorState description={error.message} requestId={error.requestId} onRetry={() => void load()} testId="org-error" /></AppShell>;
  }

  if (!me) {
    return <AppShell><EmptyState title="暂无组织信息" description="当前账号没有可展示的组织。" /></AppShell>;
  }

  return (
    <AppShell>
      <div className="oc-page" data-testid="org-page">
        <div className="oc-page-header">
          <div>
            <div className="oc-eyebrow">组织与团队</div>
            <h1 className="oc-title">{me.active_org.name}</h1>
            <p className="oc-subtitle">管理组织成员、团队、角色和企业身份接入。角色与权限以当前组织配置为准。</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link href="/org/teams" className="oc-btn">管理团队</Link>
            {canManageSecurity && <Link href="/org/identity" className="oc-btn" data-testid="identity-entry">SCIM 与身份接入</Link>}
            {canInvite && <Button variant="primary" onClick={() => { setInviteOpen(true); setInviteError(null); }} data-testid="org-invite-open">邀请成员</Button>}
          </div>
        </div>

        <section className="mt-6 grid gap-4 md:grid-cols-3" aria-label="组织概览">
          <div className="oc-card p-5"><div className="text-2xs text-fg-tertiary">当前角色</div><div className="mt-1 text-lg font-semibold" data-testid="org-current-role">{ROLE_LABEL[me.active_role] ?? me.active_role}</div></div>
          <div className="oc-card p-5"><div className="text-2xs text-fg-tertiary">成员</div><div className="mt-1 text-lg font-semibold" data-testid="org-member-count">{members.length}{quota?.members ? ` / ${quota.members}` : ""}</div></div>
          <div className="oc-card p-5"><div className="text-2xs text-fg-tertiary">团队</div><div className="mt-1 text-lg font-semibold" data-testid="org-team-count">{teams.length}</div></div>
        </section>

        <section className="mt-8">
          <div className="flex items-end justify-between gap-4">
            <div><h2 className="text-lg font-semibold">团队成员</h2><p className="mt-1 text-sm text-fg-secondary">成员按团队分组；同一成员可属于多个团队。</p></div>
            <Link href="/org/teams" className="text-sm text-primary hover:underline">团队管理 →</Link>
          </div>

          <div className="mt-4 space-y-4">
            {teams.map(({ team, members: teamMembers }) => (
              <div key={team.id} className="oc-card overflow-hidden" data-testid={`org-team-${team.id}`}>
                <div className="flex items-center justify-between border-b px-5 py-3" style={{ borderColor: "var(--oc-border)" }}>
                  <div><span className="font-medium">{team.name}</span>{team.is_default && <span className="oc-badge ml-2">默认团队</span>}</div>
                  <span className="text-xs text-fg-tertiary">{teamMembers.length} 名成员</span>
                </div>
                <div className="p-3">
                  {teamMembers.length === 0 ? <div className="px-2 py-3 text-sm text-fg-tertiary">暂无团队管理员可读成员。</div> : (
                    <ul className="divide-y" style={{ borderColor: "var(--oc-border)" }}>
                      {teamMembers.map((member) => (
                        <li key={`${team.id}-${member.user_id}`} className="flex flex-wrap items-center gap-3 px-2 py-3">
                          <div className="min-w-0 flex-1"><div className="truncate text-sm font-medium">{member.display_name || member.email}</div><div className="truncate text-xs text-fg-tertiary">{member.email}</div></div>
                          <span className="oc-badge">{member.role}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="mt-8">
          <h2 className="text-lg font-semibold">组织成员与角色</h2>
          <p className="mt-1 text-sm text-fg-secondary">角色修改立即生效，并会撤销该成员当前组织会话。</p>
          <div className="oc-card mt-4 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b text-xs text-fg-tertiary" style={{ borderColor: "var(--oc-border)" }}><tr><th className="px-5 py-3 font-medium">成员</th><th className="px-5 py-3 font-medium">状态</th><th className="px-5 py-3 font-medium">角色</th></tr></thead>
              <tbody className="divide-y" style={{ borderColor: "var(--oc-border)" }}>
                {members.map((member) => {
                  const memberId = member.member_id || member.id;
                  return (
                    <tr key={member.id} data-testid={`org-member-${memberId}`}>
                      <td className="px-5 py-3"><div className="font-medium">{member.display_name || member.email}</div><div className="text-xs text-fg-tertiary">{member.email}</div></td>
                      <td className="px-5 py-3 text-fg-secondary">{member.status || "active"}</td>
                      <td className="px-5 py-3">
                        {canAssignRole ? (
                          <select className="oc-input h-9 py-1" value={member.role} disabled={busy === `role-${memberId}`} onChange={(event) => void changeRole(member, event.target.value)} data-testid={`org-role-${memberId}`}>
                            {allowedRoles.map((role) => <option key={role} value={role}>{ROLE_LABEL[role] ?? role}</option>)}
                          </select>
                        ) : <span>{ROLE_LABEL[member.role] ?? member.role}</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        <section className="mt-8 grid gap-4 md:grid-cols-2">
          <div className="oc-card p-5"><h2 className="font-semibold">企业身份接入</h2><p className="mt-1 text-sm text-fg-secondary">进行 SSO、域名验证和 SCIM 预配。敏感密钥仅在创建时展示一次。</p>{canManageSecurity ? <Link href="/org/identity" className="oc-btn mt-4">进入身份接入</Link> : <p className="mt-3 text-xs text-fg-tertiary">当前角色无权管理企业身份接入。</p>}</div>
          <div className="oc-card p-5"><h2 className="font-semibold">企业接入检查清单</h2><p className="mt-1 text-sm text-fg-secondary">按步骤确认 SSO、域名、团队、模型、工作区策略与审计状态。</p><Link href="/onboarding" className="oc-btn mt-4">查看检查清单</Link></div>
        </section>
      </div>

      {inviteOpen && (
        <div className="fixed inset-0 z-50 grid place-items-center p-4">
          <button type="button" tabIndex={-1} aria-hidden="true" className="absolute inset-0 bg-black/45" onClick={() => setInviteOpen(false)} />
          <div role="dialog" aria-modal="true" aria-labelledby="org-invite-title" className="oc-card relative w-full max-w-md p-6" data-testid="org-invite-dialog">
            <h2 id="org-invite-title" className="text-lg font-semibold">邀请成员</h2>
            <p className="mt-1 text-sm text-fg-secondary">系统会预配成员账号并发送通知，不会通过邮件发送密码。</p>
            {inviteError && <div className="mt-4" data-testid="org-invite-error"><Banner tone="err">{inviteError}</Banner></div>}
            <label className="oc-field-label mt-4" htmlFor="invite-email">邮箱</label>
            <input id="invite-email" className="oc-input" value={inviteEmail} onChange={(event) => setInviteEmail(event.target.value)} placeholder="name@company.com" data-testid="org-invite-email" />
            <label className="oc-field-label mt-3" htmlFor="invite-role">角色</label>
            <select id="invite-role" className="oc-input" value={inviteRole} onChange={(event) => setInviteRole(event.target.value)} data-testid="org-invite-role">
              {allowedRoles.map((role) => <option key={role} value={role}>{ROLE_LABEL[role] ?? role}</option>)}
            </select>
            <div className="mt-5 flex justify-end gap-2">
              <Button onClick={() => setInviteOpen(false)}>取消</Button>
              <Button variant="primary" loading={busy === "invite"} onClick={() => void inviteMember()} data-testid="org-invite-submit">发送邀请</Button>
            </div>
          </div>
        </div>
      )}

      <div className="fixed bottom-6 right-6 z-[80] flex w-full max-w-sm flex-col gap-2" aria-live="polite">
        {toasts.map((item) => <div key={item.id} className="oc-toast" data-testid="toast" data-tone={item.tone}>{item.message}</div>)}
      </div>
    </AppShell>
  );
}