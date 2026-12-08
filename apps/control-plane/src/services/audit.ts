// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { Sqlite } from "../db/client";
import type { DatabasePort } from "../db/port";
import type { Principal } from "../types";
import type { AppContext } from "../context";
import { randomId } from "../lib/crypto";
import type { FastifyRequest } from "fastify";
import { clientIp } from "../lib/http";

export interface AuditInput {
  id?: string;
  orgId: string | null;
  actorType: "user" | "service" | "system";
  actorId?: string | null;
  actorIp?: string | null;
  userAgent?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  outcome: "success" | "denied" | "error";
  detail?: Record<string, unknown>;
  requestId?: string | null;
}

const INSERT_AUDIT = `INSERT INTO audit_logs (id, org_id, actor_type, actor_id, actor_ip, user_agent, action, resource_type,
  resource_id, outcome, detail, request_id, created_at)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function auditParams(input: AuditInput, now: number): { id: string; params: unknown[] } {
  const id = input.id ?? randomId();
  return {
    id,
    params: [
    id,
    input.orgId,
    input.actorType,
    input.actorId ?? null,
    input.actorIp ?? null,
    input.userAgent ?? null,
    input.action,
    input.resourceType,
    input.resourceId ?? null,
    input.outcome,
    JSON.stringify(input.detail ?? {}),
    input.requestId ?? null,
    now,
  ],
  };
}

/** SQLite test adapter path: synchronous, keeps existing unit-test assertions deterministic. */
export function writeAudit(sqlite: Sqlite, input: AuditInput): string {
  const prepared = auditParams(input, Date.now());
  sqlite.query(INSERT_AUDIT).run(...(prepared.params as never[]));
  return prepared.id;
}

/** Write an audit row on the caller's transaction, preserving atomic bootstrap semantics. */
export async function writeAuditInTransaction(tx: DatabasePort, input: AuditInput): Promise<string> {
  const prepared = auditParams(input, Date.now());
  await tx.run(INSERT_AUDIT, prepared.params);
  return prepared.id;
}

/** PostgreSQL path: tenant context is explicit so audit rows are never written without org scope. */
export async function writeAuditAsync(ctx: AppContext, input: AuditInput): Promise<string> {
  const prepared = auditParams(input, Date.now());
  if (input.orgId) {
    await ctx.dbPort.withTenant(input.orgId, async (tx) => {
      await tx.run(INSERT_AUDIT, prepared.params);
    }, { userId: input.actorId ?? undefined });
    return prepared.id;
  }
  await ctx.dbPort.run(INSERT_AUDIT, prepared.params);
  return prepared.id;
}

/** Stable request correlation id: accept a bounded client header, otherwise use Fastify's id. */
export function requestIdFor(request: FastifyRequest): string {
  const raw = request.headers["x-request-id"];
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (typeof header === "string" && header.trim().length > 0 && header.length <= 200) return header.trim();
  return request.id;
}

export function auditFromRequest(
  ctx: AppContext,
  input: {
    /** Preset the audit id so a business response and related event can share correlation. */
    id?: string;
    principal?: Principal;
    request: FastifyRequest;
    action: string;
    resourceType: string;
    resourceId?: string | null;
    outcome: "success" | "denied" | "error";
    orgId?: string | null;
    detail?: Record<string, unknown>;
    /** Non-session callers (SCIM service token, internal jobs) can name their actor. */
    actor?: { type: "user" | "service" | "system"; id?: string | null };
  },
): string {
  const audit: AuditInput = {
    id: input.id,
    orgId: input.orgId ?? input.principal?.orgId ?? null,
    actorType: input.actor?.type ?? (input.principal ? "user" : "system"),
    actorId: input.actor ? (input.actor.id ?? null) : (input.principal?.userId ?? null),
    actorIp: clientIp(input.request),
    userAgent: typeof input.request.headers["user-agent"] === "string" ? input.request.headers["user-agent"] : null,
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    outcome: input.outcome,
    detail: input.detail,
    requestId: requestIdFor(input.request),
  };
  if (!ctx.postgres) return writeAudit(ctx.sqlite, audit);
  // Audit is best-effort and must never fail the business request. Allocate the id first so the
  // response can correlate with the eventual audit row.
  const auditId = input.id ?? randomId();
  audit.id = auditId;
  void writeAuditAsync(ctx, audit).catch((error) => console.error("[audit] write failed", error));
  return auditId;
}
