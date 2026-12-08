// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import { ApiError, badRequest, forbidden, unauthorized } from "../lib/errors";
import { parseCookies } from "../lib/http";
import { CSRF_HEADER, CSRF_COOKIE } from "../lib/constants";
import { canonicalRole, TENANT_ROLES, type TenantRole } from "../lib/permissions";
import {
  ensureDevIdentity,
  findMembership,
  findOrgSummary,
  findUserInOrg,
  listMembershipsWithOrgs,
  orgEntitlements,
  parseSession,
} from "../services/auth";
import {
  IdentityRejection,
  authenticateOidcIdentity,
  getIdpConfig,
  listActiveMemberships,
  resolveClientSecret,
  resolveOrgByDomain,
  type OidcAssertion,
} from "../services/identity";
import { permissionsForRole } from "../services/authz";
import { revokeAllSessionsForUser, revokeDbSession } from "../services/sessions";
import { auditFromRequest } from "../services/audit";
import { currentRequestId, endSession, parseInput, requireCsrf, requireSession, startSession } from "./shared";

const devLoginSchema = z.object({
  email: z.string().email(),
});

interface OidcLoginConfig {
  orgId?: string;
  issuer?: string;
  clientId?: string;
  clientSecret?: string;
  scopes: string;
}

interface OidcState {
  redirect: string;
  expiresAt: number;
  nonce: string;
  config: OidcLoginConfig;
}

const oidcStates = new Map<string, OidcState>();

function safeRedirect(input: unknown): string {
  if (typeof input !== "string" || !input.startsWith("/") || input.startsWith("//")) return "/workspaces";
  return input;
}

function loginFailureRedirect(
  ctx: AppContext,
  request: Parameters<typeof currentRequestId>[0],
  code: string,
  reason?: string,
  requestId = currentRequestId(request),
): string {
  const target = new URL("/login", ctx.env.CONSOLE_BASE_URL);
  target.searchParams.set("error", code);
  if (reason) target.searchParams.set("reason", reason);
  if (requestId) target.searchParams.set("request_id", requestId);
  return target.toString();
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function roleOf(value: string | undefined): TenantRole {
  return canonicalRole(value ?? "") ?? "viewer";
}

async function resolveLoginConfig(ctx: AppContext, query: { org?: string; domain?: string }): Promise<OidcLoginConfig> {
  let orgId = query.org?.trim() || undefined;
  if (!orgId && query.domain) {
    const matches = await resolveOrgByDomain(ctx.dbPort, query.domain);
    if (matches.length === 0) throw badRequest("email domain is not a verified tenant domain");
    if (matches.length > 1) throw badRequest("email domain maps to multiple tenants");
    orgId = matches[0]!.orgId;
  }
  if (orgId) {
    const config = await getIdpConfig(ctx, orgId);
    if (config) {
      return {
        orgId,
        issuer: config.issuer,
        clientId: config.clientId,
        clientSecret: resolveClientSecret(ctx.env, config.clientSecretRef),
        scopes: config.scopes,
      };
    }
  }
  if (ctx.env.OIDC_MOCK) return { orgId, scopes: ctx.env.OIDC_SCOPES };
  if (!ctx.env.OIDC_ISSUER || !ctx.env.OIDC_CLIENT_ID) throw badRequest("OIDC issuer/client_id is not configured");
  return {
    orgId,
    issuer: ctx.env.OIDC_ISSUER,
    clientId: ctx.env.OIDC_CLIENT_ID,
    clientSecret: ctx.env.OIDC_CLIENT_SECRET,
    scopes: ctx.env.OIDC_SCOPES,
  };
}

function auditOidcDenied(
  ctx: AppContext,
  request: Parameters<typeof auditFromRequest>[1]["request"],
  reason: string,
  orgId: string | undefined,
  email: unknown,
): void {
  auditFromRequest(ctx, {
    request,
    action: "auth.oidc_login",
    resourceType: "session",
    resourceId: null,
    outcome: "denied",
    orgId: orgId ?? null,
    detail: { reason, email: typeof email === "string" ? email : null },
  });
}

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get("/api/v1/auth/config", async () => ({
    dev_login: ctx.env.ALLOW_DEV_LOGIN,
    oidc: {
      enabled: ctx.env.OIDC_ENABLED,
      mode: ctx.env.OIDC_MOCK ? "mock" : "oidc",
      login_url: "/api/v1/auth/login",
    },
    roles: [...TENANT_ROLES],
  }));

  /**
   * OIDC 登录入口：可按 `?org=<orgId>` 或 `?domain=<email-domain>` 选择租户 IdP；
   * 未指定时回退环境变量配置（兼容单 IdP 部署）。
   */
  app.get("/api/v1/auth/login", async (request, reply) => {
    const query = request.query as { redirect?: string; org?: string; domain?: string };
    if (!ctx.env.OIDC_ENABLED) {
      return reply.redirect(loginFailureRedirect(ctx, request, "sso_unavailable", "OIDC login is disabled"));
    }
    try {
      const config = await resolveLoginConfig(ctx, query);
      const state = crypto.randomUUID();
      const redirect = safeRedirect(query.redirect);
      oidcStates.set(state, { redirect, expiresAt: Date.now() + 10 * 60_000, nonce: crypto.randomUUID(), config });
      const redirectUri = ctx.env.OIDC_REDIRECT_URI;
      if (ctx.env.OIDC_MOCK) {
        const mock = new URL("/api/v1/auth/mock-authorize", ctx.env.PUBLIC_BASE_URL);
        mock.searchParams.set("state", state);
        mock.searchParams.set("redirect_uri", redirectUri);
        return reply.redirect(mock.pathname + mock.search);
      }
      if (!config.issuer || !config.clientId) throw badRequest("OIDC issuer/client_id is not configured");
      const authorize = new URL(`${config.issuer.replace(/\/+$/u, "")}/authorize`);
      authorize.searchParams.set("response_type", "code");
      authorize.searchParams.set("client_id", config.clientId);
      authorize.searchParams.set("redirect_uri", redirectUri);
      authorize.searchParams.set("scope", config.scopes);
      authorize.searchParams.set("state", state);
      authorize.searchParams.set("nonce", oidcStates.get(state)!.nonce);
      return reply.redirect(authorize.toString());
    } catch (error) {
      const reason = error instanceof Error ? error.message : "OIDC login failed";
      const code = query.domain && reason.includes("domain") ? "domain_not_claimed" : "sso_unavailable";
      return reply.redirect(loginFailureRedirect(ctx, request, code, reason));
    }
  });

  /** 仅 OIDC_MOCK=1：本地模拟 IdP 授权页（输入企业邮箱）。 */
  app.get("/api/v1/auth/mock-authorize", async (request, reply) => {
    if (!ctx.env.OIDC_ENABLED || !ctx.env.OIDC_MOCK) {
      return reply.redirect(loginFailureRedirect(ctx, request, "sso_unavailable", "mock OIDC is disabled"));
    }
    const query = request.query as { state?: string; email?: string; redirect_uri?: string; email_verified?: string; groups?: string };
    const state = query.state ?? "";
    if (!oidcStates.has(state)) {
      return reply.redirect(loginFailureRedirect(ctx, request, "invalid_state", "invalid or missing OIDC state"));
    }
    if (!query.email) {
      return reply
        .type("text/html; charset=utf-8")
        .send(`<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>OpenDream Cloud · Mock SSO</title>
  </head>
  <body style="font-family:sans-serif;padding:40px">
    <h2>OpenDream Cloud · Mock SSO</h2>
    <p>本地模拟企业 IdP；输入邮箱后回调控制面。</p>
    <form method="get" action="/api/v1/auth/mock-authorize">
      <input type="hidden" name="state" value="${escapeHtml(state)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(query.redirect_uri ?? "")}" />
      <input name="email" type="email" placeholder="you@company.com" required style="padding:8px;width:320px" />
      <input name="groups" placeholder="groups (comma)" style="padding:8px;width:320px" />
      <button type="submit" style="padding:8px 16px">继续</button>
    </form>
  </body>
</html>`);
    }
    const code = Buffer.from(
      JSON.stringify({
        email: query.email,
        email_verified: query.email_verified !== "false",
        groups: query.groups ? query.groups.split(",").map((group) => group.trim()).filter(Boolean) : [],
      }),
      "utf8",
    ).toString("base64url");
    const target = new URL(ctx.env.OIDC_REDIRECT_URI);
    target.searchParams.set("code", code);
    target.searchParams.set("state", state);
    return reply.redirect(target.toString());
  });

  /** OIDC 回调：只在已验证域名映射到单一租户时登录；JIT 最低角色 viewer。 */
  app.get("/api/v1/auth/callback", async (request, reply) => {
    const query = request.query as { code?: string; state?: string; error?: string; error_description?: string };
    const fail = (code: string, reason?: string) =>
      reply.redirect(loginFailureRedirect(ctx, request, code, reason));

    if (query.error) {
      const code = query.error === "access_denied" ? "access_denied" : "auth_failed";
      return fail(code, query.error_description || query.error);
    }
    if (!query.state) return fail("invalid_state", "missing OIDC state");
    const state = oidcStates.get(query.state);
    if (!state || state.expiresAt < Date.now()) {
      if (state) oidcStates.delete(query.state);
      return fail("invalid_state", "invalid or expired OIDC state");
    }
    oidcStates.delete(query.state);
    if (!query.code) return fail("idp_exchange_failed", "missing OIDC authorization code");

    let assertion: OidcAssertion;
    try {
      assertion = ctx.env.OIDC_MOCK
        ? decodeMockCode(query.code)
        : await exchangeOidcCode(state.config, query.code, ctx.env.OIDC_REDIRECT_URI);
    } catch (error) {
      auditOidcDenied(ctx, request, "idp_exchange_failed", state.config.orgId, null);
      return fail("idp_exchange_failed", error instanceof Error ? error.message : "OIDC code exchange failed");
    }

    let identity: Awaited<ReturnType<typeof authenticateOidcIdentity>>;
    try {
      identity = await authenticateOidcIdentity(ctx, assertion, { orgId: state.config.orgId });
    } catch (error) {
      if (error instanceof IdentityRejection) {
        auditOidcDenied(ctx, request, error.reason, error.orgId ?? state.config.orgId, assertion.email);
        return fail(error.reason, error.message);
      }
      return fail("auth_failed", error instanceof Error ? error.message : "OIDC identity resolution failed");
    }

    try {
      const session = await startSession(ctx, reply, {
        userId: identity.user.id,
        orgId: identity.org.id,
        role: identity.role,
        request,
      });
      auditFromRequest(ctx, {
        request,
        action: "auth.oidc_login",
        resourceType: "session",
        resourceId: session.sid,
        outcome: "success",
        orgId: identity.org.id,
        detail: { email: assertion.email, mode: ctx.env.OIDC_MOCK ? "mock" : "oidc", role: identity.role },
      });
      if (identity.jitProvisioned) {
        auditFromRequest(ctx, {
          request,
          action: "auth.jit_provision",
          resourceType: "membership",
          resourceId: identity.user.id,
          outcome: "success",
          orgId: identity.org.id,
          detail: { email: assertion.email, role: "viewer", team: "default", source: "oidc" },
        });
      }
      return reply.redirect(new URL(state.redirect, ctx.env.CONSOLE_BASE_URL).toString());
    } catch (error) {
      return fail("auth_failed", error instanceof Error ? error.message : "session creation failed");
    }
  });

  /** 刷新会话：有效会话则吊销旧行、滚动签发新会话并轮换 CSRF。 */
  app.post("/api/v1/auth/refresh", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    if (principal.sessionId) await revokeDbSession(ctx.dbPort, principal.orgId, principal.sessionId);
    const session = await startSession(ctx, reply, {
      userId: principal.userId,
      orgId: principal.orgId,
      role: principal.role,
      request,
    });
    return reply.send({
      ok: true,
      session: {
        user_id: principal.userId,
        org_id: principal.orgId,
        expires_at: new Date(session.expiresAt).toISOString(),
      },
      csrf_token: session.csrfToken,
    });
  });

  app.post("/api/v1/auth/dev-login", async (request, reply) => {
    if (!ctx.env.ALLOW_DEV_LOGIN) {
      throw forbidden("dev-login is disabled", { reason: "dev_login_disabled" });
    }
    const body = parseInput(devLoginSchema, request.body ?? {});
    const identity = await ensureDevIdentity(ctx.dbPort, body.email);
    const session = await startSession(ctx, reply, {
      userId: identity.user.id,
      orgId: identity.org.id,
      role: identity.role,
      request,
    });
    auditFromRequest(ctx, {
      request,
      action: "auth.dev_login",
      resourceType: "session",
      resourceId: session.sid,
      outcome: "success",
      orgId: identity.org.id,
      detail: { email: identity.user.email, experimental: true },
    });
    return reply.code(200).send({
      session: {
        user_id: identity.user.id,
        org_id: identity.org.id,
        expires_at: new Date(session.expiresAt).toISOString(),
        issued_at: new Date().toISOString(),
      },
      user: {
        id: identity.user.id,
        email: identity.user.email,
        display_name: identity.user.display_name,
        status: identity.user.status,
        created_at: new Date(identity.user.created_at).toISOString(),
      },
      org: { id: identity.org.id, slug: identity.org.slug, name: identity.org.name, role: identity.role },
      csrf_token: session.csrfToken,
    });
  });

  app.get("/api/v1/me", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    const user = await findUserInOrg(ctx.dbPort, principal.orgId, principal.userId);
    if (!user || user.status !== "active") throw unauthorized("Account is not active");
    const memberships = await listMembershipsWithOrgs(ctx.dbPort, principal.orgId, principal.userId);
    const active = memberships.find((membership) => membership.org_id === principal.orgId) ?? memberships[0];
    if (!active) throw unauthorized("No active organization");
    const activeRole = canonicalRole(active.role) ?? "viewer";
    const permissions = await permissionsForRole(ctx, activeRole, principal.orgId);
    const entitlements = await orgEntitlements(ctx.dbPort, principal.orgId, principal.userId);
    const cookies = parseCookies(request.headers.cookie);
    const csrf = cookies[CSRF_COOKIE];
    if (csrf) reply.header(CSRF_HEADER, csrf);
    return reply.send({
      user: {
        id: user.id,
        email: user.email,
        display_name: user.display_name,
        status: user.status,
        created_at: new Date(user.created_at).toISOString(),
      },
      orgs: memberships.map((membership) => ({
        id: membership.org_id,
        slug: membership.slug,
        name: membership.name,
        role: roleOf(membership.role),
        plan: membership.plan,
      })),
      active_org: { id: active.org_id, slug: active.slug, name: active.name, role: activeRole, plan: active.plan },
      permissions,
      roles_allowed: [...TENANT_ROLES],
      active_role: activeRole,
      entitlements,
    });
  });

  app.post("/api/v1/auth/logout", async (request, reply) => {
    const payload = parseSession(ctx.env, request.headers.cookie);
    if (!payload) {
      endSession(reply);
      return reply.code(204).send();
    }
    const cookies = parseCookies(request.headers.cookie);
    const headerToken = request.headers[CSRF_HEADER];
    if (cookies[CSRF_COOKIE] !== undefined && headerToken !== cookies[CSRF_COOKIE]) {
      throw badRequest("CSRF token missing or invalid");
    }
    const all = new URL(request.url, "http://control-plane.local").searchParams.get("all");
    const revokeAll = all === "1" || all === "true";
    let revoked = 0;
    if (revokeAll) {
      const memberships = await listActiveMemberships(ctx.dbPort, payload.sub);
      revoked = await revokeAllSessionsForUser(
        ctx.dbPort,
        payload.sub,
        memberships.map((membership) => membership.org_id),
      );
    } else {
      revoked = (await revokeDbSession(ctx.dbPort, payload.org, payload.sid)) ? 1 : 0;
    }
    auditFromRequest(ctx, {
      request,
      action: revokeAll ? "auth.logout_all" : "auth.logout",
      resourceType: "session",
      resourceId: payload.sid,
      outcome: "success",
      orgId: payload.org,
      detail: { revoked, all: revokeAll },
    });
    endSession(reply);
    return reply.code(204).send();
  });

  /**
   * 组织切换：校验目标租户 membership -> 吊销旧会话 -> 在目标 org 重签会话与新 CSRF。
   * 跨租户/非成员统一 404（不泄露存在性）。
   */
  app.post("/api/v1/auth/orgs/:orgId/switch", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    requireCsrf(request, principal);
    const params = parseInput(z.object({ orgId: z.string().uuid() }), request.params, "params");
    const membership = await findMembership(ctx.dbPort, params.orgId, principal.userId);
    if (!membership) {
      auditFromRequest(ctx, {
        request,
        principal,
        action: "auth.org_switch",
        resourceType: "org",
        resourceId: params.orgId,
        outcome: "denied",
        detail: { reason: "not_a_member" },
      });
      throw new ApiError({ code: "not_found", status: 404, message: "organization not found" });
    }
    const org = await findOrgSummary(ctx.dbPort, params.orgId, principal.userId);
    if (!org) throw new ApiError({ code: "not_found", status: 404, message: "organization not found" });
    if (principal.sessionId) await revokeDbSession(ctx.dbPort, principal.orgId, principal.sessionId);
    const role = roleOf(membership.role);
    const session = await startSession(ctx, reply, { userId: principal.userId, orgId: params.orgId, role, request });
    auditFromRequest(ctx, {
      request,
      principal,
      action: "auth.org_switch",
      resourceType: "org",
      resourceId: params.orgId,
      outcome: "success",
      orgId: params.orgId,
      detail: { from_org: principal.orgId, role },
    });
    return reply.send({
      session: {
        user_id: principal.userId,
        org_id: params.orgId,
        expires_at: new Date(session.expiresAt).toISOString(),
      },
      org: { ...org, role },
      csrf_token: session.csrfToken,
    });
  });

  // 便于本地验证：当前会话的 CSRF token（不在 openapi，仅 dev 使用）
  app.get("/api/v1/auth/csrf", async (request, reply) => {
    const principal = await requireSession(ctx, request);
    const cookies = parseCookies(request.headers.cookie);
    return reply.send({ csrf_token: cookies[CSRF_COOKIE] ?? null, request_id: currentRequestId(request) });
  });
}

function decodeMockCode(code: string): OidcAssertion {
  const decoded = JSON.parse(Buffer.from(code, "base64url").toString("utf8")) as {
    email?: string;
    email_verified?: boolean;
    groups?: string[];
  };
  return {
    email: decoded.email ?? "",
    emailVerified: decoded.email_verified !== false,
    groups: Array.isArray(decoded.groups) ? decoded.groups.filter((group) => typeof group === "string") : [],
  };
}

/** 真实 OIDC：discovery + authorization_code 换 token + userinfo。 */
async function exchangeOidcCode(config: OidcLoginConfig, code: string, redirectUri: string): Promise<OidcAssertion> {
  if (!config.issuer || !config.clientId) throw badRequest("OIDC issuer/client_id is not configured");
  const issuer = config.issuer.replace(/\/+$/u, "");
  const discoveryResponse = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5000) });
  if (!discoveryResponse.ok) throw badRequest("OIDC discovery failed");
  const discovery = (await discoveryResponse.json()) as { token_endpoint?: string; userinfo_endpoint?: string };
  if (!discovery.token_endpoint) throw badRequest("OIDC token_endpoint missing");
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: config.clientId,
  });
  if (config.clientSecret) form.set("client_secret", config.clientSecret);
  const tokenResponse = await fetch(discovery.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form,
    signal: AbortSignal.timeout(5000),
  });
  if (!tokenResponse.ok) throw badRequest("OIDC token exchange failed");
  const token = (await tokenResponse.json()) as { access_token?: string };
  if (!token.access_token || !discovery.userinfo_endpoint) throw badRequest("OIDC userinfo unavailable");
  const userinfoResponse = await fetch(discovery.userinfo_endpoint, {
    headers: { authorization: `Bearer ${token.access_token}` },
    signal: AbortSignal.timeout(5000),
  });
  if (!userinfoResponse.ok) throw badRequest("OIDC userinfo failed");
  const userinfo = (await userinfoResponse.json()) as {
    email?: string;
    email_verified?: boolean;
    preferred_username?: string;
    groups?: unknown;
    hd?: string;
  };
  const email = userinfo.email ?? (userinfo.preferred_username ? `${userinfo.preferred_username}@oidc.local` : "");
  if (!email) throw badRequest("OIDC userinfo has no email");
  return {
    email,
    emailVerified: userinfo.email_verified !== false,
    groups: Array.isArray(userinfo.groups) ? userinfo.groups.filter((group): group is string => typeof group === "string") : [],
    hd: typeof userinfo.hd === "string" ? userinfo.hd : null,
  };
}
