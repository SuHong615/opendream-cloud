// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { describe, expect, test } from "bun:test";
import {
  createApiClient,
  resolveApiBaseUrl,
  type ApiClientOptions,
  type FetchLike,
} from "../src/api/client";
import {
  ApiError,
  errorCodeLabel,
  errorMessage,
  errorRequestId,
  isAbortedError,
  isApiError,
  isConflictError,
  isForbiddenError,
  isNotFoundError,
  isUnauthorizedError,
} from "../src/api/errors";

const BASE = "https://api.example.test";

function jsonResponse(
  payload: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

interface RecordedCall {
  url: string;
  init?: RequestInit;
}

function recordingFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): { calls: RecordedCall[]; fetchImpl: FetchLike } {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { calls, fetchImpl };
}

/** A fetch that never resolves until its abort signal fires, mirroring a stalled network request. */
const hangingFetch: FetchLike = (_url, init) =>
  new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });

async function capturedError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the request to reject");
}

function headersOf(call: RecordedCall | undefined): Record<string, string> {
  return (call?.init?.headers ?? {}) as Record<string, string>;
}

describe("resolveApiBaseUrl", () => {
  test("rejects missing, blank, malformed and non-HTTP deployment addresses", () => {
    for (const raw of [undefined, null, "", "   "]) {
      const result = resolveApiBaseUrl(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain("EXPO_PUBLIC_API_BASE_URL");
    }
    const missing = resolveApiBaseUrl(undefined);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.message).toContain("未配置");

    const malformed = resolveApiBaseUrl("not a url");
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.message).toContain("不是有效的 URL");

    const ftp = resolveApiBaseUrl("ftp://api.example.test");
    expect(ftp.ok).toBe(false);
    if (!ftp.ok) expect(ftp.message).toContain("必须使用 http/https");
  });

  test("rejects embedded credentials, query strings and fragments so they can never be bundled", () => {
    const credentialCases = [
      "https://user:secret@api.example.test",
      "https://user@api.example.test",
      "https://:secret@api.example.test",
    ];
    for (const raw of credentialCases) {
      const result = resolveApiBaseUrl(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.message).toContain("不能包含用户名或密码");
        expect(result.message).not.toContain("secret");
      }
    }
    for (const raw of ["https://api.example.test?token=1", "https://api.example.test/#frag"]) {
      const result = resolveApiBaseUrl(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain("不能包含查询参数或片段");
    }
  });

  test("normalizes valid public origins and strips trailing slashes", () => {
    expect(resolveApiBaseUrl("https://api.example.test/")).toEqual({ ok: true, baseUrl: "https://api.example.test" });
    expect(resolveApiBaseUrl("  https://api.example.test/base///  ")).toEqual({
      ok: true,
      baseUrl: "https://api.example.test/base",
    });
    expect(resolveApiBaseUrl("https://api.example.test:8443/v1")).toEqual({
      ok: true,
      baseUrl: "https://api.example.test:8443/v1",
    });
    expect(resolveApiBaseUrl("http://localhost:4000")).toEqual({ ok: true, baseUrl: "http://localhost:4000" });
  });
});

describe("createApiClient request plumbing", () => {
  test("requires a non-empty base URL and absolute API paths", async () => {
    expect(() => createApiClient({ baseUrl: "///" })).toThrow("API base URL is required");
    const { fetchImpl } = recordingFetch(() => jsonResponse({ ok: true }));
    const client = createApiClient({ baseUrl: BASE, fetchImpl });
    expect(client.baseUrl).toBe(BASE);
    await expect(client.request("api/v1/me")).rejects.toThrow("API path must start with /");
  });

  test("GET sends credentials include, Accept only and never reads the CSRF token", async () => {
    let csrfReads = 0;
    const { calls, fetchImpl } = recordingFetch(() => jsonResponse({ ok: true }));
    const client = createApiClient({
      baseUrl: `${BASE}/`,
      fetchImpl,
      getCsrfToken: () => {
        csrfReads += 1;
        return "csrf-token";
      },
    });

    const result = await client.request<{ ok: boolean }>("/api/v1/me");
    expect(result).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE}/api/v1/me`);
    expect(calls[0]?.init?.method).toBe("GET");
    expect(calls[0]?.init?.body).toBeUndefined();
    expect(calls[0]?.init?.credentials).toBe("include");
    expect(headersOf(calls[0])).toEqual({ Accept: "application/json" });
    expect(csrfReads).toBe(0);
  });

  test("serializes query parameters, skips null/undefined and percent-encodes keys and values", async () => {
    const { calls, fetchImpl } = recordingFetch(() => jsonResponse({ items: [] }));
    const client = createApiClient({ baseUrl: BASE, fetchImpl });

    await client.request("/api/v1/notifications", {
      query: {
        unread: "1",
        limit: 50,
        offset: 0,
        skippedNull: null,
        skippedUndefined: undefined,
        "a b": "x&y=z",
      },
    });

    expect(calls[0]?.url).toBe(
      `${BASE}/api/v1/notifications?unread=1&limit=50&offset=0&a%20b=x%26y%3Dz`,
    );
  });

  test("write requests attach the CSRF header and JSON body, and never use GET", async () => {
    let csrfReads = 0;
    const { calls, fetchImpl } = recordingFetch(() => jsonResponse({ device: { id: "d-1" } }));
    const client = createApiClient({
      baseUrl: BASE,
      fetchImpl,
      getCsrfToken: () => {
        csrfReads += 1;
        return "csrf-write";
      },
    });

    await client.request("/api/v1/devices", {
      method: "POST",
      body: { platform: "mobile", name: "Phone" },
    });

    expect(csrfReads).toBe(1);
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.credentials).toBe("include");
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ platform: "mobile", name: "Phone" }));
    expect(headersOf(calls[0])).toEqual({
      Accept: "application/json",
      "x-csrf-token": "csrf-write",
      "Content-Type": "application/json",
    });
  });

  test("omits the CSRF header when no token is available but still sends JSON", async () => {
    const { calls, fetchImpl } = recordingFetch(() => jsonResponse({ ok: true }));
    const client = createApiClient({ baseUrl: BASE, fetchImpl, getCsrfToken: () => null });

    await client.request("/api/v1/auth/dev-login", { method: "POST", body: { email: "a@b.test" } });
    expect(headersOf(calls[0])["x-csrf-token"]).toBeUndefined();
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ email: "a@b.test" }));
  });

  test("stores rotated CSRF tokens from response headers and ignores responses without one", async () => {
    const rotated: string[] = [];
    let call = 0;
    const { fetchImpl } = recordingFetch(() => {
      call += 1;
      return call === 1
        ? jsonResponse({ csrf_token: "rotated-1" }, { headers: { "x-csrf-token": "rotated-1" } })
        : jsonResponse({ ok: true });
    });
    const options: ApiClientOptions = {
      baseUrl: BASE,
      fetchImpl,
      setCsrfToken: (token) => rotated.push(token),
    };
    const client = createApiClient(options);

    await client.request("/api/v1/auth/refresh", { method: "POST" });
    await client.request("/api/v1/me");
    expect(rotated).toEqual(["rotated-1"]);
  });
});

describe("createApiClient error handling", () => {
  test("maps the control-plane error envelope to ApiError fields", async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse(
        {
          error: {
            code: "forbidden",
            message: "缺少权限",
            reason: "insufficient_permission",
            details: { permission: "notify.read" },
            request_id: "req-403",
          },
        },
        { status: 403 },
      ),
    );
    const client = createApiClient({ baseUrl: BASE, fetchImpl });

    const error = await capturedError(client.request("/api/v1/notifications"));
    expect(isApiError(error)).toBe(true);
    if (!isApiError(error)) return;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(403);
    expect(error.code).toBe("forbidden");
    expect(error.message).toBe("缺少权限");
    expect(error.reason).toBe("insufficient_permission");
    expect(error.details).toEqual({ permission: "notify.read" });
    expect(error.requestId).toBe("req-403");
    expect(isForbiddenError(error)).toBe(true);
    expect(isUnauthorizedError(error)).toBe(false);
    expect(isConflictError(error)).toBe(false);
    expect(isNotFoundError(error)).toBe(false);
    expect(isAbortedError(error)).toBe(false);
  });

  test("falls back to a generic http_error when the envelope is missing or malformed", async () => {
    for (const body of [
      { error: "not-an-object" },
      { error: { message: "missing code" } },
      { message: "no error key" },
      null,
    ]) {
      const { fetchImpl } = recordingFetch(() => jsonResponse(body, { status: 502 }));
      const client = createApiClient({ baseUrl: BASE, fetchImpl });
      const error = await capturedError(client.request("/api/v1/me"));
      expect(isApiError(error)).toBe(true);
      if (isApiError(error)) {
        expect(error.status).toBe(502);
        expect(error.code).toBe("http_error");
        expect(error.message).toBe("请求失败（HTTP 502）");
      }
    }
  });

  test("maps non-JSON error bodies to http_error instead of leaking raw HTML", async () => {
    const { fetchImpl } = recordingFetch(
      () => new Response("<html>bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } }),
    );
    const client = createApiClient({ baseUrl: BASE, fetchImpl });
    const error = await capturedError(client.request("/api/v1/me"));
    expect(isApiError(error)).toBe(true);
    if (isApiError(error)) {
      expect(error.code).toBe("http_error");
      expect(error.message).toBe("请求失败（HTTP 502）");
    }
  });

  test("keeps 409 conflicts distinguishable for approval state transitions", async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse(
        { error: { code: "invalid_state_transition", message: "approval has already been decided", reason: "conflict" } },
        { status: 409 },
      ),
    );
    const client = createApiClient({ baseUrl: BASE, fetchImpl });
    const error = await capturedError(client.request("/api/v1/approvals/a-1/decision", { method: "POST" }));
    expect(isConflictError(error)).toBe(true);
    if (isApiError(error)) {
      expect(error.status).toBe(409);
      expect(error.code).toBe("invalid_state_transition");
    }
  });

  test("never falls back to sample data for invalid or empty successful responses", async () => {
    const invalidJson = recordingFetch(() => new Response("{not-json", { status: 200 }));
    const invalidClient = createApiClient({ baseUrl: BASE, fetchImpl: invalidJson.fetchImpl });
    const invalid = await capturedError(invalidClient.request("/api/v1/notifications"));
    expect(isApiError(invalid)).toBe(true);
    if (isApiError(invalid)) {
      expect(invalid.status).toBe(200);
      expect(invalid.code).toBe("invalid_response");
      expect(invalid.message).toContain("无法解析");
    }

    const empty = recordingFetch(() => new Response("", { status: 200 }));
    const emptyClient = createApiClient({ baseUrl: BASE, fetchImpl: empty.fetchImpl });
    const emptyError = await capturedError(emptyClient.request("/api/v1/notifications"));
    expect(isApiError(emptyError)).toBe(true);
    if (isApiError(emptyError)) {
      expect(emptyError.code).toBe("invalid_response");
      expect(emptyError.message).toContain("空响应");
    }

    const noContent = recordingFetch(() => new Response(null, { status: 204 }));
    const noContentClient = createApiClient({ baseUrl: BASE, fetchImpl: noContent.fetchImpl });
    await expect(noContentClient.request<void>("/api/v1/auth/logout", { method: "POST" })).resolves.toBeUndefined();
  });

  test("fires onUnauthorized exactly once on 401 unless the probe opts out", async () => {
    let unauthorized = 0;
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({ error: { code: "unauthenticated", message: "session expired" } }, { status: 401 }),
    );
    const client = createApiClient({ baseUrl: BASE, fetchImpl, onUnauthorized: () => (unauthorized += 1) });

    const error = await capturedError(client.request("/api/v1/notifications"));
    expect(isUnauthorizedError(error)).toBe(true);
    expect(unauthorized).toBe(1);

    await capturedError(client.request("/api/v1/me", { skipUnauthorizedHandler: true }));
    expect(unauthorized).toBe(1);

    const nonJson = recordingFetch(() => new Response("<html>unauthorized</html>", { status: 401 }));
    const nonJsonClient = createApiClient({ baseUrl: BASE, fetchImpl: nonJson.fetchImpl, onUnauthorized: () => (unauthorized += 1) });
    const nonJsonError = await capturedError(nonJsonClient.request("/api/v1/notifications"));
    expect(isUnauthorizedError(nonJsonError)).toBe(true);
    expect(unauthorized).toBe(2);
  });

  test("reports timeouts as ApiError timeout without touching the unauthorized callback", async () => {
    let unauthorized = 0;
    const client = createApiClient({
      baseUrl: BASE,
      fetchImpl: hangingFetch,
      timeoutMs: 10,
      onUnauthorized: () => (unauthorized += 1),
    });
    const error = await capturedError(client.request("/api/v1/tasks"));
    expect(isApiError(error)).toBe(true);
    if (isApiError(error)) {
      expect(error.status).toBe(0);
      expect(error.code).toBe("timeout");
      expect(error.message).toContain("超时");
    }
    expect(isAbortedError(error)).toBe(true);
    expect(unauthorized).toBe(0);
  });

  test("reports caller cancellation as aborted", async () => {
    const client = createApiClient({ baseUrl: BASE, fetchImpl: hangingFetch, timeoutMs: 5_000 });
    const controller = new AbortController();
    const pending = client.request("/api/v1/tasks", { signal: controller.signal });
    controller.abort();
    const error = await capturedError(pending);
    expect(isApiError(error)).toBe(true);
    if (isApiError(error)) {
      expect(error.code).toBe("aborted");
      expect(error.status).toBe(0);
    }

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    const immediate = await capturedError(client.request("/api/v1/tasks", { signal: alreadyAborted.signal }));
    expect(isApiError(immediate) && immediate.code === "aborted").toBe(true);
  });

  test("reports network failures as network_error", async () => {
    const fetchImpl: FetchLike = async () => {
      throw new TypeError("fetch failed: ECONNREFUSED");
    };
    const client = createApiClient({ baseUrl: BASE, fetchImpl });
    const error = await capturedError(client.request("/api/v1/me"));
    expect(isApiError(error)).toBe(true);
    if (isApiError(error)) {
      expect(error.status).toBe(0);
      expect(error.code).toBe("network_error");
      expect(error.message).toContain("无法连接服务器");
    }
  });
});

describe("error helpers", () => {
  test("format messages, codes and request ids without inventing data", () => {
    const apiError = new ApiError({
      status: 403,
      code: "forbidden",
      message: "缺少权限",
      reason: "insufficient_permission",
      requestId: "req-1",
    });
    expect(errorMessage(apiError)).toBe("缺少权限");
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("plain")).toBe("plain");
    expect(errorMessage(null)).toContain("未知错误");
    expect(errorCodeLabel(apiError)).toBe("HTTP 403 / forbidden / insufficient_permission");
    expect(errorCodeLabel(new ApiError({ status: 0, code: "timeout", message: "超时" }))).toBe("timeout");
    expect(errorCodeLabel(new Error("boom"))).toBeNull();
    expect(errorRequestId(apiError)).toBe("req-1");
    expect(errorRequestId(new Error("boom"))).toBeNull();
    expect(isAbortedError(new ApiError({ status: 0, code: "timeout", message: "超时" }))).toBe(true);
    expect(isAbortedError(new ApiError({ status: 0, code: "network_error", message: "x" }))).toBe(false);
    expect(isNotFoundError(new ApiError({ status: 404, code: "not_found", message: "x" }))).toBe(true);
  });
});
