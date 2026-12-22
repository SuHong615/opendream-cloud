// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { OrgRole } from "./lib/constants";

/** 每请求身份（AsyncLocalStorage / request 装饰器） */
export interface Principal {
  kind: "session" | "api_key" | "device";
  userId: string;
  orgId: string;
  role: OrgRole;
  scopes: string[];
  sessionId?: string;
  apiKeyId?: string;
  deviceId?: string;
}

export interface SessionPayload {
  sub: string;
  org: string;
  sid: string;
  exp: number;
  /** Role snapshot at session issue time; write paths that need freshness re-read memberships. */
  role?: OrgRole;
}

export interface RequestMeta {
  requestId: string;
  principal?: Principal;
}
