// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context";
import type { Principal } from "../types";
import { badRequest, forbidden, unauthorized } from "../lib/errors";
import { signCookie } from "../lib/crypto";
import { clearCookie, clientIp, parseCookies, requestIdOf, setCookie } from "../lib/http";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE, SESSION_TTL_SECONDS } from "../lib/constants";
import { requirePrincipal, requireSessionPrincipal } from "../services/auth";
import { createDbSession } from "../services/sessions";
import type { OrgRole } from "../lib/constants";

export function parseInput<T>(schema: z.ZodType<T>, value: unknown, where = "body"): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw badRequest(`invalid ${where}`, {
      issues: result.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    });
  }
  return result.data;
}

/** Session authentication re-reads membership/user so role changes take effect immediately. */
export async function requireSession(ctx: AppContext, request: FastifyRequest): Promise<Principal> {
  return requireSessionPrincipal(ctx.env, ctx.dbPort, request);
}

/** Session or `Authorization: Bearer ock_...`; API-key lookups need the async DB port. */
export async function requireAnyPrincipal(ctx: AppContext, request: FastifyRequest): Promise<Principal> {
  return requirePrincipal(ctx.env, ctx.dbPort, request);
}

/** API Key scope 校验（会话 principal scopes=["*"] 直接通过）。 */
export function requireScope(principal: Principal, scope: string): void {
  if (principal.scopes.includes("*")) return;
  if (!principal.scopes.includes(scope)) {
    throw forbidden(`API key missing scope: ${scope}`, { required_scope: scope });
  }
}

/** 写操作 CSRF：会话认证必须带 `x-csrf-token` 且与 Cookie 一致；API Key 不需要。 */
export function requireCsrf(request: FastifyRequest, principal: Principal): void {
  if (principal.kind !== "session") return;
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;
  const cookies = parseCookies(request.headers.cookie);
  const cookieToken = cookies[CSRF_COOKIE];
  const headerToken = request.headers[CSRF_HEADER];
  if (typeof headerToken !== "string" || !cookieToken || headerToken !== cookieToken) {
    throw forbidden("CSRF token missing or invalid", { reason: "csrf" });
  }
}

export async function startSession(
  ctx: AppContext,
  reply: FastifyReply,
  input: { userId: string; orgId: string; role?: OrgRole; request?: FastifyRequest },
): Promise<{ sid: string; csrfToken: string; expiresAt: number }> {
  const session = await createDbSession(ctx.dbPort, {
    orgId: input.orgId,
    userId: input.userId,
    ip: input.request ? clientIp(input.request) : null,
    userAgent:
      input.request && typeof input.request.headers["user-agent"] === "string" ? input.request.headers["user-agent"] : null,
  });
  const { sid, csrfToken, expiresAt } = session;
  const token = signCookie(ctx.env.SESSION_SECRET, {
    sub: input.userId,
    org: input.orgId,
    sid,
    exp: expiresAt,
    role: input.role ?? "viewer",
  });
  setCookie(reply, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    maxAge: SESSION_TTL_SECONDS,
  });
  setCookie(reply, CSRF_COOKIE, csrfToken, {
    httpOnly: false,
    secure: true,
    sameSite: "Lax",
    maxAge: SESSION_TTL_SECONDS,
  });
  return { sid, csrfToken, expiresAt };
}

export function endSession(reply: FastifyReply): void {
  clearCookie(reply, SESSION_COOKIE);
  clearCookie(reply, CSRF_COOKIE);
}

export function currentRequestId(request: FastifyRequest): string {
  return requestIdOf(request);
}

export function assertAuthenticated(principal: Principal | undefined): Principal {
  if (!principal) throw unauthorized();
  return principal;
}
