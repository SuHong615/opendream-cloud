// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { ApiError, isApiError } from "./errors";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ApiClientOptions {
  baseUrl: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  getCsrfToken?: () => string | null;
  setCsrfToken?: (token: string) => void;
  onUnauthorized?: () => void;
}

export interface ApiRequestOptions {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  query?: Record<string, string | number | boolean | null | undefined>;
  signal?: AbortSignal;
  /** Used by session restore/probe so the global handled-401 callback is not fired twice. */
  skipUnauthorizedHandler?: boolean;
}

export interface ApiClient {
  request<T>(path: string, options?: ApiRequestOptions): Promise<T>;
  readonly baseUrl: string;
}

export type ApiBaseConfig =
  | { ok: true; baseUrl: string }
  | { ok: false; message: string };

/**
 * Validates the compile-time public deployment address. Credentials, query strings and fragments
 * are rejected so they can never be bundled or accidentally sent to the API.
 */
export function resolveApiBaseUrl(raw: string | undefined | null): ApiBaseConfig {
  const value = raw?.trim();
  if (!value) {
    return {
      ok: false,
      message: "未配置 EXPO_PUBLIC_API_BASE_URL。请在 apps/mobile/.env 中设置云端 HTTPS API 地址后重新启动应用。",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, message: "EXPO_PUBLIC_API_BASE_URL 不是有效的 URL。" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, message: "EXPO_PUBLIC_API_BASE_URL 必须使用 http/https 协议。" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, message: "EXPO_PUBLIC_API_BASE_URL 不能包含用户名或密码。" };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, message: "EXPO_PUBLIC_API_BASE_URL 不能包含查询参数或片段。" };
  }
  const baseUrl = parsed.toString().replace(/\/+$/u, "");
  if (!baseUrl) return { ok: false, message: "EXPO_PUBLIC_API_BASE_URL 不能为空。" };
  return { ok: true, baseUrl };
}

function buildUrl(
  baseUrl: string,
  path: string,
  query?: ApiRequestOptions["query"],
): string {
  if (!path.startsWith("/")) throw new Error("API path must start with /");
  const pairs: string[] = [];
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === null || value === undefined) continue;
      pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
  }
  const suffix = pairs.length > 0 ? `?${pairs.join("&")}` : "";
  return `${baseUrl}${path}${suffix}`;
}

function parseErrorEnvelope(status: number, payload: unknown): ApiError {
  if (payload && typeof payload === "object" && "error" in payload) {
    const error = (payload as { error?: unknown }).error;
    if (error && typeof error === "object") {
      const record = error as Record<string, unknown>;
      if (typeof record.code === "string") {
        return new ApiError({
          status,
          code: record.code,
          message: typeof record.message === "string" ? record.message : record.code,
          reason: typeof record.reason === "string" ? record.reason : undefined,
          details:
            record.details && typeof record.details === "object" && !Array.isArray(record.details)
              ? (record.details as Record<string, unknown>)
              : undefined,
          requestId: typeof record.request_id === "string" ? record.request_id : undefined,
        });
      }
    }
  }
  return new ApiError({ status, code: "http_error", message: `请求失败（HTTP ${status}）` });
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const baseUrl = options.baseUrl.replace(/\/+$/u, "");
  if (!baseUrl) throw new Error("API base URL is required");
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 15_000;

  async function request<T>(path: string, requestOptions: ApiRequestOptions = {}): Promise<T> {
    const method = requestOptions.method ?? "GET";
    const url = buildUrl(baseUrl, path, requestOptions.query);
    const headers: Record<string, string> = { Accept: "application/json" };
    const write = method !== "GET";
    if (write) {
      const csrf = options.getCsrfToken?.();
      if (csrf) headers["x-csrf-token"] = csrf;
    }
    let serializedBody: string | undefined;
    if (requestOptions.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(requestOptions.body);
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const externalSignal = requestOptions.signal;
    const forwardAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener("abort", forwardAbort, { once: true });
    }

    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: serializedBody,
        credentials: "include",
        signal: controller.signal,
      });
      const rotatedCsrf = response.headers.get("x-csrf-token");
      if (rotatedCsrf) options.setCsrfToken?.(rotatedCsrf);
      text = await response.text();
    } catch (error) {
      if (isApiError(error)) throw error;
      if (timedOut) {
        throw new ApiError({ status: 0, code: "timeout", message: "请求超时，请检查网络连接后重试。" });
      }
      if (externalSignal?.aborted || controller.signal.aborted) {
        throw new ApiError({ status: 0, code: "aborted", message: "请求已取消。" });
      }
      throw new ApiError({
        status: 0,
        code: "network_error",
        message: "无法连接服务器，请检查 API 地址与网络连接。",
      });
    } finally {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener("abort", forwardAbort);
    }

    let payload: unknown = undefined;
    if (text.length > 0) {
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        if (!response.ok) {
          const error = parseErrorEnvelope(response.status, null);
          if (response.status === 401 && !requestOptions.skipUnauthorizedHandler) options.onUnauthorized?.();
          throw error;
        }
        throw new ApiError({
          status: response.status,
          code: "invalid_response",
          message: "服务器返回了无法解析的响应，生产环境不会回退到示例数据。",
        });
      }
    }

    if (!response.ok) {
      const error = parseErrorEnvelope(response.status, payload);
      if (response.status === 401 && !requestOptions.skipUnauthorizedHandler) options.onUnauthorized?.();
      throw error;
    }

    if (payload === undefined && response.status !== 204 && response.status !== 205) {
      throw new ApiError({
        status: response.status,
        code: "invalid_response",
        message: "服务器返回了空响应。",
      });
    }
    return payload as T;
  }

  return { request, baseUrl };
}
