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

function auditParams(input: AuditInput, now: number): unknown[] {
  return [
    randomId(),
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
  ];
}

/** SQLite test adapter path: synchronous, keeps existing unit-test assertions deterministic. */
export function writeAudit(sqlite: Sqlite, input: AuditInput): void {
  sqlite.query(INSERT_AUDIT).run(...(auditParams(input, Date.now()) as never[]));
}

/** Write an audit row on the caller's transaction, preserving atomic bootstrap semantics. */
export async function writeAuditInTransaction(tx: DatabasePort, input: AuditInput): Promise<void> {
  await tx.run(INSERT_AUDIT, auditParams(input, Date.now()));
}

/** PostgreSQL path: tenant context is explicit so audit rows are never written without org scope. */
export async function writeAuditAsync(ctx: AppContext, input: AuditInput): Promise<void> {
  const params = auditParams(input, Date.now());
  if (input.orgId) {
    await ctx.dbPort.withTenant(input.orgId, async (tx) => {
      await tx.run(INSERT_AUDIT, params);
    }, { userId: input.actorId ?? undefined });
    return;
  }
  await ctx.dbPort.run(INSERT_AUDIT, params);
}

export function auditFromRequest(
  ctx: AppContext,
  input: {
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
): void {
  const audit: AuditInput = {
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
    requestId: typeof input.request.headers["x-request-id"] === "string" ? input.request.headers["x-request-id"] : null,
  };
  if (!ctx.postgres) {
    writeAudit(ctx.sqlite, audit);
    return;
  }
  // Audit is best-effort and must never fail the business request.
  void writeAuditAsync(ctx, audit).catch((error) => console.error("[audit] write failed", error));
}
