// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { describe, expect, test } from "bun:test";
import { fileStorageFor, S3FileStorage } from "../src/services/file-storage";

/**
 * P1 FileSpace object-storage fail-closed behaviour (unit level).
 *
 * InMemory bytes are test-only: any non-test environment without S3_* configuration must fail
 * uploads and downloads with a stable 503 storage_unavailable and never write metadata. The
 * HTTP-level proof of that 503 path lives in test/p1-filespace-storage-pg.test.ts because a
 * non-test app instance requires PostgreSQL (SQLite is test-only per buildApp).
 */
describe("P1 FileSpace object-storage fail-closed", () => {
  test("fileStorageFor is undefined outside test mode without S3 config", () => {
    const noS3 = fileStorageFor({
      env: {
        NODE_ENV: "development",
        S3_ENDPOINT: undefined,
        S3_BUCKET: undefined,
        S3_ACCESS_KEY: undefined,
        S3_SECRET_KEY: undefined,
        S3_REGION: "us-east-1",
        S3_FORCE_PATH_STYLE: true,
        S3_PREFIX: "opendream/exports",
      },
    } as never);
    expect(noS3).toBeUndefined();

    const testMode = fileStorageFor({
      env: {
        NODE_ENV: "test",
        S3_ENDPOINT: undefined,
        S3_BUCKET: undefined,
        S3_ACCESS_KEY: undefined,
        S3_SECRET_KEY: undefined,
        S3_REGION: "us-east-1",
        S3_FORCE_PATH_STYLE: true,
        S3_PREFIX: "opendream/exports",
      },
    } as never);
    expect(testMode?.kind).toBe("memory");
  });

  test("S3FileStorage.fromContext is undefined without S3 credentials and present with them", () => {
    const unconfigured = S3FileStorage.fromContext({
      env: {
        NODE_ENV: "production",
        S3_ENDPOINT: undefined,
        S3_BUCKET: undefined,
        S3_ACCESS_KEY: undefined,
        S3_SECRET_KEY: undefined,
        S3_REGION: "us-east-1",
        S3_FORCE_PATH_STYLE: true,
        S3_PREFIX: "opendream/exports",
      },
    } as never);
    expect(unconfigured).toBeUndefined();

    const configured = S3FileStorage.fromContext({
      env: {
        NODE_ENV: "production",
        S3_ENDPOINT: "http://minio:9000",
        S3_BUCKET: "opendream-files",
        S3_ACCESS_KEY: "opendream",
        S3_SECRET_KEY: "opendream-minio-change-me",
        S3_REGION: "us-east-1",
        S3_FORCE_PATH_STYLE: true,
        S3_PREFIX: "opendream/files/",
      },
    } as never);
    expect(configured?.kind).toBe("s3");
  });
});
