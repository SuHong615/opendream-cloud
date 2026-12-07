"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { ROLE_LABEL } from "@opendream-cloud/shared/permissions";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { Banner, Button, EmptyState, ErrorState, Skeleton } from "@/components/ui";
import { ApiError, api } from "@/lib/api";
import type { Me, Team, TeamMember } from "@/lib/types";

const TEAM_ROLE_LABEL: Record<string, string> = {
  team_admin: ROLE_LABEL.team_admin,
  lead: "负责人",
  member: "成员",
  viewer: "只读成员",
};

type ToastItem = { id: number; tone: "ok" | "err"; message: string };

function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : "操作失败，请重试";
}

export default function TeamsPage() {
  const [me, setMe] = useState<Me | null>(null);
  const [teams, setTeams] = useState<Team[]>([]);
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null);
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [membersLoading, setMembersLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState({ name: "", slug: "", description: "" });
  const [editTarget, setEditTarget] = useState<Team | null>(null);
  const [editForm, setEditForm] = useState({ name: "", description: "" });
  const [deleteTarget, setDeleteTarget] = useState<Team | null>(null);
  const [memberForm, setMemberForm] = useState({ email: "", role: "member" });
  const [memberError, setMemberError] = useState<string | null>(null);

  const toast = useCallback((message: string, tone: ToastItem["tone"] = "ok") => {
    const id = Date.now() + Math.random();
    setToasts((items) => [...items.slice(-2), { id, tone, message }]);
    window.setTimeout(() => setToasts((items) => items.filter((item) => item.id !== id)), 4000);
  }, []);

  const loadMembers = useCallback(async (teamId: string) => {
    setMembersLoading(true);
    setMemberError(null);
    try {
      const result = await api.listTeamMembers(teamId);
      setMembers(result.items);
    } catch (err) {
      setMembers([]);
      if (err instanceof ApiError && err.status !== 401) setMemberError(errorMessage(err));
    } finally {
      setMembersLoading(false);
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [identity, result] = await Promise.all([api.me(), api.listTeams()]);
      setMe(identity);
      setTeams(result.items);
      setSelectedTeamId((current) => {
        if (current && result.items.some((team) => team.id === current)) return current;
        return result.items[0]?.id ?? null;
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setError(err instanceof ApiError
        ? { message: err.message, requestId: err.requestId }
        : { message: "加载团队失败，请重试" });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (selectedTeamId) void loadMembers(selectedTeamId);
    else setMembers([]);
  }, [loadMembers, selectedTeamId]);

  const permissions = useMemo(() => new Set(me?.permissions ?? []), [me]);
  const canManageTeams = permissions.has("team.manage");
  const canManageMembers = permissions.has("team.member.manage");
  const selectedTeam = teams.find((team) => team.id === selectedTeamId) ?? null;
  const activeRole = me?.active_role || me?.active_org.role;

  async function createTeam() {
    if (!createForm.name.trim()) return;
    setBusy("create");
    try {
      const team = await api.createTeam({
        name: createForm.name.trim(),
        slug: createForm.slug.trim() || undefined,
        description: createForm.description.trim() || undefined,
      });
      setTeams((items) => [...items, team]);
      setSelectedTeamId(team.id);
      setCreateOpen(false);
      setCreateForm({ name: "", slug: "", description: "" });
      toast(`团队「${team.name}」已创建。`);
    } catch (err) {
      toast(errorMessage(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function updateTeam() {
    if (!editTarget || !editForm.name.trim()) return;
    setBusy(`edit-${editTarget.id}`);
    try {
      const updated = await api.updateTeam(editTarget.id, {
        name: editForm.name.trim(),
        description: editForm.description.trim() || null,
      });
      setTeams((items) => items.map((team) => team.id === updated.id ? updated : team));
      setEditTarget(null);
      toast("团队信息已更新。");
    } catch (err) {
      toast(errorMessage(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function deleteTeam() {
    if (!deleteTarget) return;
    setBusy(`delete-${deleteTarget.id}`);
    try {
      await api.deleteTeam(deleteTarget.id);
      const remaining = teams.filter((team) => team.id !== deleteTarget.id);
      setTeams(remaining);
      if (selectedTeamId === deleteTarget.id) setSelectedTeamId(remaining[0]?.id ?? null);
      setDeleteTarget(null);
      toast("团队已删除。");
    } catch (err) {
      toast(errorMessage(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function addMember() {
    if (!selectedTeam || !memberForm.email.trim()) return;
    setBusy("add-member");
    setMemberError(null);
    try {
      await api.addTeamMember(selectedTeam.id, {
        email: memberForm.email.trim(),
        role: memberForm.role,
      });
      setMemberForm({ email: "", role: "member" });
      await loadMembers(selectedTeam.id);
      await load();
      toast("团队成员已添加。");
    } catch (err) {
      const message = errorMessage(err);
      setMemberError(message);
      toast(message, "err");
    } finally {
      setBusy(null);
    }
  }

  async function removeMember(member: TeamMember) {
    if (!selectedTeam) return;
    setBusy(`member-${member.user_id}`);
    try {
      await api.removeTeamMember(selectedTeam.id, member.user_id);
      await loadMembers(selectedTeam.id);
      await load();
      toast("团队成员已移除。");
    } catch (err) {
      toast(errorMessage(err), "err");
    } finally {
      setBusy(null);
    }
  }

  if (loading) {
    return <AppShell><div className="space-y-4" data-testid="teams-loading"><Skeleton lines={4} /><Skeleton lines={6} /></div></AppShell>;
  }
  if (error) {
    return <AppShell><ErrorState description={error.message} requestId={error.requestId} onRetry={() => void load()} testId="teams-error" /></AppShell>;
  }
  if (!me) {
    return <AppShell><EmptyState title="暂无团队数据" description="当前账号没有可展示的团队。" testId="teams-empty" /></AppShell>;
  }

  return (
    <AppShell>
      <div className="oc-page" data-testid="teams-page">
        <div className="oc-page-header">
          <div>
            <div className="oc-eyebrow">组织与团队</div>
            <h1 className="oc-title">团队管理</h1>
            <p className="oc-subtitle">团队归属用于工作区可见范围与用量归属。团队不是租户边界，组织隔离仍由服务端 RLS 保证。</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <a href="/org" className="oc-btn">返回组织</a>
            {canManageTeams && <Button variant="primary" onClick={() => setCreateOpen(true)} data-testid="team-create-open">新建团队</Button>}
          </div>
        </div>

        {!canManageTeams && (
          <div className="mt-5" data-testid="teams-readonly">
            <Banner tone="info">当前角色为只读，不能创建、修改或删除团队。</Banner>
          </div>
        )}

        <div className="mt-6 grid gap-5 lg:grid-cols-[320px,1fr]">
          <section className="oc-card overflow-hidden" aria-label="团队列表">
            <div className="border-b px-5 py-3" style={{ borderColor: "var(--oc-border)" }}>
              <h2 className="font-semibold">团队（{teams.length}）</h2>
            </div>
            {teams.length === 0 ? (
              <div className="px-5 py-8 text-sm text-fg-secondary" data-testid="teams-empty">暂无团队。</div>
            ) : (
              <ul className="divide-y" style={{ borderColor: "var(--oc-border)" }}>
                {teams.map((team) => (
                  <li key={team.id}>
                    <button
                      type="button"
                      className="flex w-full items-start justify-between gap-3 px-5 py-4 text-left hover:bg-hover"
                      onClick={() => setSelectedTeamId(team.id)}
                      aria-current={team.id === selectedTeamId ? "true" : undefined}
                      data-testid={`team-row-${team.id}`}
                    >
                      <span className="min-w-0">
                        <span className="flex items-center gap-2">
                          <span className="truncate text-sm font-medium">{team.name}</span>
                          {team.is_default && <span className="oc-badge">默认</span>}
                        </span>
                        <span className="mt-1 block truncate text-xs text-fg-tertiary">{team.slug} · {team.member_count} 名成员</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="oc-card" aria-label="团队详情" data-testid="team-detail">
            {!selectedTeam ? (
              <EmptyState title="选择一个团队" description="从左侧选择团队以查看成员和管理操作。" testId="team-detail-empty" />
            ) : (
              <>
                <div className="flex flex-wrap items-start justify-between gap-3 border-b px-5 py-4" style={{ borderColor: "var(--oc-border)" }}>
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="text-lg font-semibold" data-testid="team-detail-name">{selectedTeam.name}</h2>
                      {selectedTeam.is_default && <span className="oc-badge">默认团队</span>}
                    </div>
                    <p className="mt-1 text-sm text-fg-secondary">{selectedTeam.description || "暂无团队描述。"}</p>
                    <p className="mt-1 font-mono text-xs text-fg-tertiary">{selectedTeam.slug}</p>
                  </div>
                  {canManageTeams && (
                    <div className="flex gap-2">
                      <Button
                        className="oc-btn-sm"
                        onClick={() => { setEditTarget(selectedTeam); setEditForm({ name: selectedTeam.name, description: selectedTeam.description ?? "" }); }}
                        data-testid="team-edit-open"
                      >
                        编辑
                      </Button>
                      {!selectedTeam.is_default && (
                        <Button variant="danger" className="oc-btn-sm" onClick={() => setDeleteTarget(selectedTeam)} data-testid="team-delete-open">
                          删除
                        </Button>
                      )}
                    </div>
                  )}
                </div>

                <div className="px-5 py-4">
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="font-semibold">团队成员</h3>
                    <span className="text-xs text-fg-tertiary">{members.length} 人</span>
                  </div>

                  {canManageMembers && (
                    <div className="mt-3 rounded-lg border p-3" style={{ borderColor: "var(--oc-border)" }}>
                      {memberError && <div className="mb-3"><Banner tone="err" testId="team-member-error">{memberError}</Banner></div>}
                      <div className="flex flex-wrap items-end gap-2">
                        <div className="min-w-[220px] flex-1">
                          <label className="oc-field-label" htmlFor="team-member-email">成员邮箱</label>
                          <input id="team-member-email" className="oc-input" value={memberForm.email} onChange={(event) => setMemberForm((form) => ({ ...form, email: event.target.value }))} placeholder="name@company.com" data-testid="team-member-email" />
                        </div>
                        <div>
                          <label className="oc-field-label" htmlFor="team-member-role">团队角色</label>
                          <select id="team-member-role" className="oc-input" value={memberForm.role} onChange={(event) => setMemberForm((form) => ({ ...form, role: event.target.value }))} data-testid="team-member-role">
                            {Object.entries(TEAM_ROLE_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                          </select>
                        </div>
                        <Button variant="primary" loading={busy === "add-member"} onClick={() => void addMember()} data-testid="team-member-add">添加成员</Button>
                      </div>
                    </div>
                  )}

                  {membersLoading ? (
                    <div className="mt-4"><Skeleton lines={3} /></div>
                  ) : members.length === 0 ? (
                    <p className="mt-4 text-sm text-fg-tertiary">暂无可见成员。</p>
                  ) : (
                    <ul className="mt-4 divide-y" style={{ borderColor: "var(--oc-border)" }}>
                      {members.map((member) => (
                        <li key={member.user_id} className="flex flex-wrap items-center gap-3 py-3" data-testid={`team-member-${member.user_id}`}>
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-sm font-medium">{member.display_name || member.email}</div>
                            <div className="truncate text-xs text-fg-tertiary">{member.email}</div>
                          </div>
                          <span className="oc-badge">{TEAM_ROLE_LABEL[member.role] ?? member.role}</span>
                          {canManageMembers && (
                            <Button variant="ghost" className="oc-btn-sm" loading={busy === `member-${member.user_id}`} onClick={() => void removeMember(member)} data-testid={`team-member-remove-${member.user_id}`}>移除</Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </>
            )}
          </section>
        </div>

        <p className="mt-4 text-xs text-fg-tertiary">当前组织角色：{activeRole}</p>
      </div>

      {createOpen && (
        <div className="fixed inset-0 z-50 grid place-items-center p-4">
          <button type="button" tabIndex={-1} aria-hidden="true" className="absolute inset-0 bg-black/45" onClick={() => setCreateOpen(false)} />
          <div role="dialog" aria-modal="true" aria-labelledby="team-create-title" className="oc-card relative w-full max-w-md p-6" data-testid="team-create-dialog">
            <h2 id="team-create-title" className="text-lg font-semibold">新建团队</h2>
            <label className="oc-field-label mt-4" htmlFor="team-name">名称</label>
            <input id="team-name" className="oc-input" value={createForm.name} onChange={(event) => setCreateForm((form) => ({ ...form, name: event.target.value }))} data-testid="team-name" />
            <label className="oc-field-label mt-3" htmlFor="team-slug">Slug（可选）</label>
            <input id="team-slug" className="oc-input" value={createForm.slug} onChange={(event) => setCreateForm((form) => ({ ...form, slug: event.target.value }))} placeholder="platform-team" data-testid="team-slug" />
            <label className="oc-field-label mt-3" htmlFor="team-description">描述（可选）</label>
            <input id="team-description" className="oc-input" value={createForm.description} onChange={(event) => setCreateForm((form) => ({ ...form, description: event.target.value }))} data-testid="team-description" />
            <div className="mt-5 flex justify-end gap-2">
              <Button onClick={() => setCreateOpen(false)}>取消</Button>
              <Button variant="primary" loading={busy === "create"} onClick={() => void createTeam()} data-testid="team-create-submit">创建</Button>
            </div>
          </div>
        </div>
      )}

      {editTarget && (
        <div className="fixed inset-0 z-50 grid place-items-center p-4">
          <button type="button" tabIndex={-1} aria-hidden="true" className="absolute inset-0 bg-black/45" onClick={() => setEditTarget(null)} />
          <div role="dialog" aria-modal="true" aria-labelledby="team-edit-title" className="oc-card relative w-full max-w-md p-6" data-testid="team-edit-dialog">
            <h2 id="team-edit-title" className="text-lg font-semibold">编辑团队</h2>
            <label className="oc-field-label mt-4" htmlFor="team-edit-name">名称</label>
            <input id="team-edit-name" className="oc-input" value={editForm.name} onChange={(event) => setEditForm((form) => ({ ...form, name: event.target.value }))} data-testid="team-edit-name" />
            <label className="oc-field-label mt-3" htmlFor="team-edit-description">描述</label>
            <input id="team-edit-description" className="oc-input" value={editForm.description} onChange={(event) => setEditForm((form) => ({ ...form, description: event.target.value }))} data-testid="team-edit-description" />
            <div className="mt-5 flex justify-end gap-2">
              <Button onClick={() => setEditTarget(null)}>取消</Button>
              <Button variant="primary" loading={busy === `edit-${editTarget.id}`} onClick={() => void updateTeam()} data-testid="team-edit-submit">保存</Button>
            </div>
          </div>
        </div>
      )}

      {deleteTarget && (
        <div className="fixed inset-0 z-50 grid place-items-center p-4">
          <button type="button" tabIndex={-1} aria-hidden="true" className="absolute inset-0 bg-black/45" onClick={() => setDeleteTarget(null)} />
          <div role="dialog" aria-modal="true" aria-labelledby="team-delete-title" className="oc-card relative w-full max-w-md p-6" data-testid="team-delete-dialog">
            <h2 id="team-delete-title" className="text-lg font-semibold">删除团队</h2>
            <p className="mt-2 text-sm text-fg-secondary">确定删除「{deleteTarget.name}」？仍被工作区引用的团队会被控制面拒绝。</p>
            <div className="mt-5 flex justify-end gap-2">
              <Button onClick={() => setDeleteTarget(null)}>取消</Button>
              <Button variant="danger" loading={busy === `delete-${deleteTarget.id}`} onClick={() => void deleteTeam()} data-testid="team-delete-submit">确认删除</Button>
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