"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { Banner, Button, EmptyState, ErrorState, Skeleton } from "@/components/ui";
import { ApiError, api, formatTime } from "@/lib/api";
import type { IdpConfig, Me, OrgDomain, ScimToken } from "@/lib/types";

type ToastItem = { id: number; tone: "ok" | "err"; message: string };

function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : "操作失败，请重试";
}

/** Only list metadata ever reaches the table; plaintext is shown once and discarded. */
function toPublicToken(token: ScimToken): ScimToken {
  return {
    id: token.id,
    label: token.label,
    prefix: token.prefix,
    created_by: token.created_by,
    created_at: token.created_at,
    last_used_at: token.last_used_at,
    expires_at: token.expires_at,
    revoked_at: token.revoked_at,
  };
}

export default function IdentityPage() {
  const [me, setMe] = useState<Me | null>(null);
  const [idp, setIdp] = useState<IdpConfig | null>(null);
  const [domains, setDomains] = useState<OrgDomain[]>([]);
  const [tokens, setTokens] = useState<ScimToken[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [plaintext, setPlaintext] = useState<{ token: string; warning: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [domainInput, setDomainInput] = useState("");
  const [tokenOpen, setTokenOpen] = useState(false);
  const [tokenForm, setTokenForm] = useState({ label: "", expiresAt: "" });
  const [idpForm, setIdpForm] = useState({
    issuer: "",
    clientId: "",
    clientSecret: "",
    scopes: "openid profile email",
    groupClaim: "groups",
    jitEnabled: true,
    scimOnly: false,
  });

  const toast = useCallback((message: string, tone: ToastItem["tone"] = "ok") => {
    const id = Date.now() + Math.random();
    setToasts((items) => [...items.slice(-2), { id, tone, message }]);
    window.setTimeout(() => setToasts((items) => items.filter((item) => item.id !== id)), 4000);
  }, []);

  const applyIdp = useCallback((next: IdpConfig | null) => {
    setIdp(next);
    if (next) {
      setIdpForm({
        issuer: next.issuer ?? "",
        clientId: next.client_id ?? "",
        clientSecret: "",
        scopes: next.scopes ?? "openid profile email",
        groupClaim: next.group_claim ?? "groups",
        jitEnabled: next.jit_enabled ?? true,
        scimOnly: next.scim_only ?? false,
      });
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const identity = await api.me();
      setMe(identity);
      const permissions = new Set(identity.permissions);
      const adminAuthorized =
        identity.active_role === "org_admin" &&
        (permissions.has("org.security.read") || permissions.has("scim.manage"));
      if (!adminAuthorized) {
        setLoading(false);
        return;
      }
      const orgId = identity.active_org.id;
      const [idpResult, domainResult, tokenResult] = await Promise.allSettled([
        api.getIdp(orgId),
        api.listDomains(orgId),
        permissions.has("scim.manage") ? api.listScimTokens(orgId) : Promise.resolve({ items: [] as ScimToken[] }),
      ]);
      if (idpResult.status === "fulfilled") applyIdp(idpResult.value.idp);
      else if (!(idpResult.reason instanceof ApiError && idpResult.reason.status === 403)) throw idpResult.reason;
      if (domainResult.status === "fulfilled") setDomains(domainResult.value.items);
      else if (!(domainResult.reason instanceof ApiError && domainResult.reason.status === 403)) throw domainResult.reason;
      if (tokenResult.status === "fulfilled") setTokens(tokenResult.value.items.map(toPublicToken));
      else if (!(tokenResult.reason instanceof ApiError && tokenResult.reason.status === 403)) throw tokenResult.reason;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setError(err instanceof ApiError
        ? { message: err.message, requestId: err.requestId }
        : { message: "加载企业身份接入失败，请重试" });
    } finally {
      setLoading(false);
    }
  }, [applyIdp]);

  useEffect(() => { void load(); }, [load]);

  const permissions = useMemo(() => new Set(me?.permissions ?? []), [me]);
  const canManageScim = permissions.has("scim.manage");
  const canManageDomain = permissions.has("domain.manage");
  const canManageIdp = permissions.has("idp.manage");
  const authorized = me?.active_role === "org_admin" && (permissions.has("org.security.read") || canManageScim);

  async function saveIdp() {
    if (!me || !idpForm.issuer.trim() || !idpForm.clientId.trim()) return;
    setBusy("idp");
    try {
      const input: Parameters<typeof api.updateIdp>[1] = {
        issuer: idpForm.issuer.trim(),
        client_id: idpForm.clientId.trim(),
        scopes: idpForm.scopes.trim() || undefined,
        group_claim: idpForm.groupClaim.trim() || undefined,
        jit_enabled: idpForm.jitEnabled,
        scim_only: idpForm.scimOnly,
      };
      if (idpForm.clientSecret) input.client_secret = idpForm.clientSecret;
      const result = await api.updateIdp(me.active_org.id, input);
      applyIdp(result.idp);
      toast("SSO 配置已保存；现有组织会话已失效，需要重新登录。");
    } catch (err) {
      toast(errorMessage(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function removeIdp() {
    if (!me) return;
    setBusy("idp-delete");
    try {
      await api.deleteIdp(me.active_org.id);
      applyIdp(null);
      toast("SSO 配置已删除。");
    } catch (err) {
      toast(errorMessage(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function addDomain() {
    if (!me || !domainInput.trim()) return;
    setBusy("domain-add");
    try {
      const created = await api.createDomain(me.active_org.id, domainInput.trim());
      setDomains((items) => [...items, created]);
      setDomainInput("");
      toast("域名已登记；请按验证令牌配置 DNS TXT 记录。");
    } catch (err) {
      toast(errorMessage(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function verifyDomain(domain: OrgDomain) {
    if (!me || !domain.verification_token) return;
    setBusy(`domain-verify-${domain.id}`);
    try {
      const verified = await api.verifyDomain(me.active_org.id, domain.id, domain.verification_token);
      setDomains((items) => items.map((item) => item.id === verified.id ? verified : item));
      toast("域名验证成功。");
    } catch (err) {
      toast(errorMessage(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function removeDomain(domain: OrgDomain) {
    if (!me) return;
    setBusy(`domain-delete-${domain.id}`);
    try {
      await api.deleteDomain(me.active_org.id, domain.id);
      setDomains((items) => items.filter((item) => item.id !== domain.id));
      toast("域名已删除。");
    } catch (err) {
      toast(errorMessage(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function createToken() {
    if (!me) return;
    setBusy("token-create");
    try {
      const created = await api.createScimToken(me.active_org.id, {
        label: tokenForm.label.trim() || undefined,
        expires_at: tokenForm.expiresAt ? new Date(tokenForm.expiresAt).toISOString() : undefined,
      });
      if (!created.plaintext) throw new Error("服务端未返回一次性明文");
      setTokens((items) => [toPublicToken(created), ...items]);
      setPlaintext({ token: created.plaintext, warning: created.warning ?? "请立即保存，此后无法再次获取明文" });
      setCopied(false);
      setTokenOpen(false);
      setTokenForm({ label: "", expiresAt: "" });
      toast("SCIM Token 已创建，并已写入审计日志。");
    } catch (err) {
      toast(errorMessage(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function rotateToken(token: ScimToken) {
    if (!me) return;
    setBusy(`token-rotate-${token.id}`);
    try {
      const created = await api.rotateScimToken(me.active_org.id, token.id);
      if (!created.plaintext) throw new Error("服务端未返回一次性明文");
      setTokens((items) => [toPublicToken(created), ...items.filter((item) => item.id !== token.id)]);
      setPlaintext({ token: created.plaintext, warning: created.warning ?? "请立即保存，此后无法再次获取明文" });
      setCopied(false);
      toast("SCIM Token 已轮换，并已写入审计日志。");
    } catch (err) {
      toast(errorMessage(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function revokeToken(token: ScimToken) {
    if (!me) return;
    setBusy(`token-revoke-${token.id}`);
    try {
      await api.revokeScimToken(me.active_org.id, token.id);
      setTokens((items) => items.map((item) => item.id === token.id ? { ...item, revoked_at: new Date().toISOString() } : item));
      toast("SCIM Token 已撤销，并已写入审计日志。");
    } catch (err) {
      toast(errorMessage(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function copyPlaintext() {
    if (!plaintext) return;
    try {
      await navigator.clipboard.writeText(plaintext.token);
      setCopied(true);
    } catch {
      toast("复制失败，请手动选择令牌文本。", "err");
    }
  }

  if (loading) {
    return <AppShell><div className="space-y-4" data-testid="identity-loading"><Skeleton lines={4} /><Skeleton lines={6} /></div></AppShell>;
  }
  if (error) {
    return <AppShell><ErrorState description={error.message} requestId={error.requestId} onRetry={() => void load()} testId="identity-error" /></AppShell>;
  }
  if (!me) {
    return <AppShell><EmptyState title="暂无身份数据" description="当前账号没有可展示的企业身份配置。" testId="identity-empty" /></AppShell>;
  }
  if (!authorized) {
    return (
      <AppShell>
        <EmptyState
          title="没有访问权限"
          description="企业身份接入仅组织管理员可见；当前账号不能查看 SSO、域名或 SCIM Token。"
          testId="identity-forbidden"
          action={<Link href="/org" className="oc-btn mt-2">返回组织与团队</Link>}
        />
      </AppShell>
    );
  }

  return (
    <AppShell>
      <div className="oc-page" data-testid="identity-page">
        <div className="oc-page-header">
          <div>
            <div className="oc-eyebrow">组织与团队</div>
            <h1 className="oc-title">企业身份接入</h1>
            <p className="oc-subtitle">配置企业 SSO、验证邮箱域名并管理 SCIM 预配 Token。密钥类字段不会回显，也不会写入日志。</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link href="/org" className="oc-btn">返回组织</Link>
            <Link href="/onboarding" className="oc-btn oc-btn-primary">接入检查清单</Link>
          </div>
        </div>

        <section className="mt-6 oc-card p-5" data-testid="idp-section">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="font-semibold">SSO / OIDC</h2>
              <p className="mt-1 text-sm text-fg-secondary">保存 IdP 配置会撤销该组织现有浏览器会话。</p>
            </div>
            {idp?.has_client_secret && <span className="oc-badge oc-badge-primary">客户端密钥已配置</span>}
          </div>
          {!canManageIdp && <div className="mt-3"><Banner tone="info">当前角色只能查看 SSO 配置，不能修改。</Banner></div>}
          <div className="mt-4 grid gap-3 md:grid-cols-2">
            <div>
              <label className="oc-field-label" htmlFor="idp-issuer">Issuer URL</label>
              <input id="idp-issuer" className="oc-input" value={idpForm.issuer} disabled={!canManageIdp} onChange={(event) => setIdpForm((form) => ({ ...form, issuer: event.target.value }))} placeholder="https://idp.example.com" data-testid="idp-issuer" />
            </div>
            <div>
              <label className="oc-field-label" htmlFor="idp-client-id">Client ID</label>
              <input id="idp-client-id" className="oc-input" value={idpForm.clientId} disabled={!canManageIdp} onChange={(event) => setIdpForm((form) => ({ ...form, clientId: event.target.value }))} data-testid="idp-client-id" />
            </div>
            <div>
              <label className="oc-field-label" htmlFor="idp-client-secret">Client Secret</label>
              <input id="idp-client-secret" type="password" autoComplete="new-password" className="oc-input" value={idpForm.clientSecret} disabled={!canManageIdp} onChange={(event) => setIdpForm((form) => ({ ...form, clientSecret: event.target.value }))} placeholder={idp?.has_client_secret ? "留空表示保留已保存密钥" : "仅写入，不回显"} data-testid="idp-client-secret" />
            </div>
            <div>
              <label className="oc-field-label" htmlFor="idp-scopes">Scopes</label>
              <input id="idp-scopes" className="oc-input" value={idpForm.scopes} disabled={!canManageIdp} onChange={(event) => setIdpForm((form) => ({ ...form, scopes: event.target.value }))} data-testid="idp-scopes" />
            </div>
            <div>
              <label className="oc-field-label" htmlFor="idp-group-claim">Group Claim</label>
              <input id="idp-group-claim" className="oc-input" value={idpForm.groupClaim} disabled={!canManageIdp} onChange={(event) => setIdpForm((form) => ({ ...form, groupClaim: event.target.value }))} data-testid="idp-group-claim" />
            </div>
            <div className="flex items-end gap-4 pb-2 text-sm">
              <label className="flex items-center gap-2"><input type="checkbox" checked={idpForm.jitEnabled} disabled={!canManageIdp} onChange={(event) => setIdpForm((form) => ({ ...form, jitEnabled: event.target.checked }))} data-testid="idp-jit" />JIT 预配</label>
              <label className="flex items-center gap-2"><input type="checkbox" checked={idpForm.scimOnly} disabled={!canManageIdp} onChange={(event) => setIdpForm((form) => ({ ...form, scimOnly: event.target.checked }))} data-testid="idp-scim-only" />仅 SCIM 登录</label>
            </div>
          </div>
          {canManageIdp && (
            <div className="mt-4 flex justify-end gap-2">
              {idp && <Button variant="danger" loading={busy === "idp-delete"} onClick={() => void removeIdp()} data-testid="idp-delete">删除配置</Button>}
              <Button variant="primary" loading={busy === "idp"} onClick={() => void saveIdp()} data-testid="idp-save">保存 SSO 配置</Button>
            </div>
          )}
        </section>

        <section className="mt-6 oc-card p-5" data-testid="domains-section">
          <div>
            <h2 className="font-semibold">域名验证</h2>
            <p className="mt-1 text-sm text-fg-secondary">用于把企业邮箱域归属到当前组织。</p>
          </div>
          {canManageDomain && (
            <div className="mt-4 flex flex-wrap items-end gap-2">
              <div className="min-w-[240px] flex-1">
                <label className="oc-field-label" htmlFor="domain-input">邮箱域名</label>
                <input id="domain-input" className="oc-input" value={domainInput} onChange={(event) => setDomainInput(event.target.value)} placeholder="company.com" data-testid="domain-input" />
              </div>
              <Button variant="primary" loading={busy === "domain-add"} onClick={() => void addDomain()} data-testid="domain-add">添加域名</Button>
            </div>
          )}
          {domains.length === 0 ? (
            <p className="mt-4 text-sm text-fg-tertiary" data-testid="domains-empty">暂未登记域名。</p>
          ) : (
            <ul className="mt-4 divide-y" style={{ borderColor: "var(--oc-border)" }}>
              {domains.map((domain) => (
                <li key={domain.id} className="py-3" data-testid={`domain-row-${domain.id}`}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{domain.domain}</span>
                    <span className="oc-badge">{domain.verified ? "已验证" : "待验证"}</span>
                    <div className="flex-1" />
                    {!domain.verified && canManageDomain && (
                      <Button className="oc-btn-sm" loading={busy === `domain-verify-${domain.id}`} onClick={() => void verifyDomain(domain)} data-testid={`domain-verify-${domain.id}`}>验证</Button>
                    )}
                    {canManageDomain && (
                      <Button variant="ghost" className="oc-btn-sm" loading={busy === `domain-delete-${domain.id}`} onClick={() => void removeDomain(domain)} data-testid={`domain-delete-${domain.id}`}>删除</Button>
                    )}
                  </div>
                  {!domain.verified && domain.verification_token && (
                    <div className="mt-2 rounded-md px-3 py-2 font-mono text-xs" style={{ background: "var(--oc-surface-hover)" }} data-testid={`domain-token-${domain.id}`}>
                      DNS TXT: {domain.verification_token}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        {canManageScim && (
          <section className="mt-6 oc-card p-5" data-testid="scim-section">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="font-semibold">SCIM Token</h2>
                <p className="mt-1 text-sm text-fg-secondary">Token 明文只在创建或轮换后展示一次；列表仅保留前缀与元数据。创建、轮换和撤销都会写入审计日志。</p>
              </div>
              <Button variant="primary" onClick={() => setTokenOpen(true)} data-testid="scim-create-open">创建 Token</Button>
            </div>
            {tokens.length === 0 ? (
              <p className="mt-4 text-sm text-fg-tertiary" data-testid="scim-empty">暂无 SCIM Token。</p>
            ) : (
              <ul className="mt-4 divide-y" style={{ borderColor: "var(--oc-border)" }}>
                {tokens.map((token) => (
                  <li key={token.id} className="flex flex-wrap items-center gap-3 py-3" data-testid={`scim-token-${token.id}`}>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium">{token.label || "未命名 Token"}</div>
                      <div className="truncate font-mono text-xs text-fg-tertiary" data-testid={`scim-prefix-${token.id}`}>{token.prefix || "—"}…</div>
                      <div className="mt-0.5 text-xs text-fg-tertiary">创建 {formatTime(token.created_at)}{token.expires_at ? ` · 过期 ${formatTime(token.expires_at)}` : ""}</div>
                    </div>
                    {token.revoked_at ? <span className="oc-badge">已撤销</span> : (
                      <>
                        <Button className="oc-btn-sm" loading={busy === `token-rotate-${token.id}`} onClick={() => void rotateToken(token)} data-testid={`scim-rotate-${token.id}`}>轮换</Button>
                        <Button variant="danger" className="oc-btn-sm" loading={busy === `token-revoke-${token.id}`} onClick={() => void revokeToken(token)} data-testid={`scim-revoke-${token.id}`}>撤销</Button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        <div className="mt-6 rounded-lg border border-dashed px-4 py-3 text-sm text-fg-secondary" style={{ borderColor: "var(--oc-border)" }}>
          SSO 与 SCIM 配置和需求文档的差异见 <Link href="/onboarding" className="text-primary hover:underline">企业接入检查清单</Link>。
        </div>
      </div>

      {plaintext && (
        <div className="fixed inset-0 z-50 grid place-items-center p-4">
          <div role="dialog" aria-modal="true" aria-labelledby="scim-plaintext-title" className="oc-card relative w-full max-w-lg p-6" data-testid="scim-plaintext">
            <h2 id="scim-plaintext-title" className="text-lg font-semibold">立即保存 SCIM Token</h2>
            <p className="mt-2 text-sm text-fg-secondary">{plaintext.warning}</p>
            <div className="mt-4 break-all rounded-lg border px-3 py-2 font-mono text-sm" style={{ borderColor: "var(--oc-border)", background: "var(--oc-surface-hover)" }} data-testid="scim-plaintext-value">{plaintext.token}</div>
            <div className="mt-5 flex justify-end gap-2">
              <Button onClick={() => void copyPlaintext()} data-testid="scim-plaintext-copy">{copied ? "已复制" : "复制"}</Button>
              <Button variant="primary" onClick={() => setPlaintext(null)} data-testid="scim-plaintext-close">我已保存，关闭</Button>
            </div>
          </div>
        </div>
      )}

      {tokenOpen && (
        <div className="fixed inset-0 z-50 grid place-items-center p-4">
          <button type="button" tabIndex={-1} aria-hidden="true" className="absolute inset-0 bg-black/45" onClick={() => setTokenOpen(false)} />
          <div role="dialog" aria-modal="true" aria-labelledby="scim-create-title" className="oc-card relative w-full max-w-md p-6" data-testid="scim-create-dialog">
            <h2 id="scim-create-title" className="text-lg font-semibold">创建 SCIM Token</h2>
            <label className="oc-field-label mt-4" htmlFor="scim-label">标签</label>
            <input id="scim-label" className="oc-input" value={tokenForm.label} onChange={(event) => setTokenForm((form) => ({ ...form, label: event.target.value }))} placeholder="Okta 生产预配" data-testid="scim-label" />
            <label className="oc-field-label mt-3" htmlFor="scim-expires">过期时间（可选）</label>
            <input id="scim-expires" type="datetime-local" className="oc-input" value={tokenForm.expiresAt} onChange={(event) => setTokenForm((form) => ({ ...form, expiresAt: event.target.value }))} data-testid="scim-expires" />
            <div className="mt-5 flex justify-end gap-2">
              <Button onClick={() => setTokenOpen(false)}>取消</Button>
              <Button variant="primary" loading={busy === "token-create"} onClick={() => void createToken()} data-testid="scim-create-submit">创建</Button>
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