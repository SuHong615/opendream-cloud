// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { describe, expect, test } from "bun:test";
import { isAllowedEntryUrl, resolveAppEntryUrl } from "../src/apps/links";

describe("isAllowedEntryUrl", () => {
  test("accepts absolute http/https URLs without credentials", () => {
    expect(isAllowedEntryUrl("https://docs.acme.test")).toBe(true);
    expect(isAllowedEntryUrl("http://localhost:8080/app")).toBe(true);
    expect(isAllowedEntryUrl("https://docs.acme.test/path?x=1#top")).toBe(true);
  });

  test("rejects missing, malformed, non-HTTP and credential-bearing URLs", () => {
    for (const value of [
      undefined,
      null,
      "",
      "   ",
      "docs.acme.test",
      "//docs.acme.test",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,hi",
      "ftp://docs.acme.test",
      "https://user:secret@docs.acme.test",
      "https://user@docs.acme.test",
    ]) {
      expect(isAllowedEntryUrl(value)).toBe(false);
    }
  });
});

describe("resolveAppEntryUrl", () => {
  test("prefers the app payload entry_url, then url, without fabricating links", () => {
    expect(resolveAppEntryUrl({ id: "app-1", entry_url: "https://entry.acme.test", url: "https://url.acme.test" })).toBe(
      "https://entry.acme.test",
    );
    expect(resolveAppEntryUrl({ id: "app-1", entry_url: null, url: "https://url.acme.test" })).toBe(
      "https://url.acme.test",
    );
    expect(resolveAppEntryUrl({ id: "app-1", url: "https://url.acme.test" })).toBe("https://url.acme.test");
    expect(resolveAppEntryUrl({ id: "app-1", url: null, entry_url: null })).toBeNull();
    expect(resolveAppEntryUrl({ id: "app-1" })).toBeNull();
  });

  test("ignores unsafe direct URLs instead of opening them", () => {
    expect(resolveAppEntryUrl({ id: "app-1", url: "javascript:alert(1)" })).toBeNull();
    expect(resolveAppEntryUrl({ id: "app-1", entry_url: "https://user:pass@app.acme.test" })).toBeNull();
  });

  test("uses only a running deployment for the same app with an allowed URL", () => {
    const deployments = [
      { app_id: "app-other", status: "running" as const, url: "https://other.acme.test" },
      { app_id: "app-1", status: "stopped" as const, url: "https://stopped.acme.test" },
      { app_id: "app-1", status: "running" as const, url: "javascript:alert(1)" },
      { app_id: "app-1", status: "running" as const, url: null },
      { app_id: "app-1", status: "running" as const, url: "https://live.acme.test" },
    ];
    expect(resolveAppEntryUrl({ id: "app-1", url: null }, deployments)).toBe("https://live.acme.test");
  });

  test("returns null when no real running deployment exists", () => {
    const deployments = [
      { app_id: "app-1", status: "stopped" as const, url: "https://stopped.acme.test" },
      { app_id: "app-1", status: "failed" as const, url: "https://failed.acme.test" },
      { app_id: "app-2", status: "running" as const, url: "https://other.acme.test" },
    ];
    expect(resolveAppEntryUrl({ id: "app-1", url: null }, deployments)).toBeNull();
    expect(resolveAppEntryUrl({ id: "app-1", url: null }, [])).toBeNull();
    expect(resolveAppEntryUrl({ id: "app-1", url: null })).toBeNull();
  });

  test("falls back to a running deployment when the direct URL is unsafe", () => {
    const deployments = [{ app_id: "app-1", status: "running" as const, url: "https://live.acme.test" }];
    expect(resolveAppEntryUrl({ id: "app-1", url: "ftp://bad.test" }, deployments)).toBe("https://live.acme.test");
  });
});
