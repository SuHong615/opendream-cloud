// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

/** Structured error raised by the mobile API client. Mirrors the control-plane error envelope. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly reason?: string;
  readonly details?: Record<string, unknown>;
  readonly requestId?: string;

  constructor(input: {
    status: number;
    code: string;
    message: string;
    reason?: string;
    details?: Record<string, unknown>;
    requestId?: string;
  }) {
    super(input.message);
    this.name = "ApiError";
    this.status = input.status;
    this.code = input.code;
    this.reason = input.reason;
    this.details = input.details;
    this.requestId = input.requestId;
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

export function isAbortedError(error: unknown): boolean {
  return isApiError(error) && (error.code === "aborted" || error.code === "timeout");
}

export function isUnauthorizedError(error: unknown): boolean {
  return isApiError(error) && error.status === 401;
}

export function isForbiddenError(error: unknown): boolean {
  return isApiError(error) && error.status === 403;
}

export function isConflictError(error: unknown): boolean {
  return isApiError(error) && error.status === 409;
}

export function isNotFoundError(error: unknown): boolean {
  return isApiError(error) && error.status === 404;
}

export function errorMessage(error: unknown): string {
  if (isApiError(error)) return error.message;
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  if (typeof error === "string" && error.trim().length > 0) return error;
  return "发生未知错误，请稍后重试。";
}

export function errorCodeLabel(error: unknown): string | null {
  if (!isApiError(error)) return null;
  const parts = [error.status > 0 ? `HTTP ${error.status}` : null, error.code, error.reason ?? null].filter(Boolean);
  return parts.length > 0 ? parts.join(" / ") : null;
}

export function errorRequestId(error: unknown): string | null {
  return isApiError(error) && error.requestId ? error.requestId : null;
}
