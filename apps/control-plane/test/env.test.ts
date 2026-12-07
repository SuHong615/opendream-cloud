// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { describe, expect, test } from "bun:test";
import { DEV_DEFAULT_SECRETS, loadEnv } from "../src/env";

const explicitProductionSecrets = {
  SESSION_SECRET: "prod-session-secret-0123456789abcdef",
  APIKEY_PEPPER: "prod-apikey-pepper-0123456789abcdef",
  TICKET_SECRET: "prod-ticket-secret-0123456789abcdef",
  MEMORY_API_KEY: "prod-memory-api-key",
  MODEL_SECRET_KEY: "prod-model-secret-key-0123456789abcdef",
};

function productionEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "production",
    PROVISIONER: "k8s",
    ...explicitProductionSecrets,
    ...overrides,
  };
}

describe("production secret guardrails", () => {
  for (const [key, value] of Object.entries(DEV_DEFAULT_SECRETS)) {
    test(`rejects development default ${key}`, () => {
      expect(() => loadEnv(productionEnv({ [key]: value }))).toThrow(key);
    });
  }

  test("accepts explicit production secrets", () => {
    const env = loadEnv(productionEnv());
    expect(env.NODE_ENV).toBe("production");
    expect(env.MODEL_SECRET_KEY).toBe(explicitProductionSecrets.MODEL_SECRET_KEY);
  });

  test("requires MODEL_SECRET_KEY with an explanatory error", () => {
    const input = productionEnv();
    delete input.MODEL_SECRET_KEY;
    expect(() => loadEnv(input)).toThrow(/MODEL_SECRET_KEY is required in production.*SESSION_SECRET fallback/);
  });

  test("requires MODEL_SECRET_KEY to be at least 32 characters in production", () => {
    expect(() => loadEnv(productionEnv({ MODEL_SECRET_KEY: "short-production-model-key" }))).toThrow(
      /MODEL_SECRET_KEY must be at least 32 characters/,
    );
  });

  test("development may use the shared defaults", () => {
    const env = loadEnv({ NODE_ENV: "development" });
    expect(env.SESSION_SECRET).toBe(DEV_DEFAULT_SECRETS.SESSION_SECRET);
    expect(env.APIKEY_PEPPER).toBe(DEV_DEFAULT_SECRETS.APIKEY_PEPPER);
    expect(env.TICKET_SECRET).toBe(DEV_DEFAULT_SECRETS.TICKET_SECRET);
    expect(env.MEMORY_API_KEY).toBe(DEV_DEFAULT_SECRETS.MEMORY_API_KEY);
  });
});
