// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { describe, expect, test } from "bun:test";
import type { S3Client } from "@aws-sdk/client-s3";
import {
  fileStorageFor,
  InMemoryFileStorage,
  S3FileStorage,
  StorageObjectNotFoundError,
  StorageUnavailableError,
} from "../src/services/file-storage";

/**
 * P1 FileSpace object-storage fail-closed behaviour (unit level).
 *
 * InMemory bytes are test-only: any non-test environment without S3_* configuration must fail
 * uploads and downloads with a stable 503 storage_unavailable and never write metadata. The
 * HTTP-level proof of that 503 path lives in test/p1-filespace-storage-pg.test.ts because a
 * non-test app instance requires PostgreSQL (SQLite is test-only per buildApp).
 *
 * S3 error classification is proven here with a fake `send()` so we do not depend on a live
 * bucket and do not touch Bun's irreversible `mock.module`.
 */

/** A fake S3Client whose `send` is driven by a per-command handler. */
function fakeS3(
  handler: (command: { constructor: { name: string } }) => Promise<unknown> | never,
): S3Client {
  return { send: handler } as unknown as S3Client;
}

function s3Error(name: string, message = name): Error {
  const error = new Error(message);
  (error as Error & { name: string }).name = name;
  return error;
}

function commandName(command: { constructor: { name: string } }): string {
  return command.constructor.name;
}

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

  test("get maps NoSuchKey to StorageObjectNotFoundError and reachability to StorageUnavailableError", async () => {
    const missing = new S3FileStorage(
      fakeS3(() => {
        throw s3Error("NoSuchKey");
      }),
      "opendream-files",
      "opendream/files",
    );
    await expect(missing.get("org/space/a.txt")).rejects.toBeInstanceOf(StorageObjectNotFoundError);

    const unreachable = new S3FileStorage(
      fakeS3(() => {
        throw new Error("ECONNREFUSED");
      }),
      "opendream-files",
      "opendream/files",
    );
    await expect(unreachable.get("org/space/a.txt")).rejects.toBeInstanceOf(StorageUnavailableError);
  });

  test("put lazily creates a missing bucket and returns byte size and sha256", async () => {
    const calls: string[] = [];
    const storage = new S3FileStorage(
      fakeS3((command) => {
        const name = commandName(command);
        calls.push(name);
        if (name === "HeadBucketCommand") throw s3Error("NotFound");
        return Promise.resolve({});
      }),
      "opendream-files",
      "opendream/files",
    );
    const body = new Uint8Array([1, 2, 3]);
    const result = await storage.put("org/space/a.txt", body, "text/plain");
    expect(calls).toEqual(["HeadBucketCommand", "CreateBucketCommand", "PutObjectCommand"]);
    expect(result.size).toBe(3);
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/u);
  });

  test("put skips bucket creation when the bucket already exists", async () => {
    const calls: string[] = [];
    const storage = new S3FileStorage(
      fakeS3((command) => {
        calls.push(commandName(command));
        return Promise.resolve({});
      }),
      "opendream-files",
      "opendream/files",
    );
    await storage.put("org/space/a.txt", new Uint8Array([1]), "text/plain");
    expect(calls).toEqual(["HeadBucketCommand", "PutObjectCommand"]);
  });

  test("put tolerates a concurrent bucket-creation race", async () => {
    const calls: string[] = [];
    const storage = new S3FileStorage(
      fakeS3((command) => {
        const name = commandName(command);
        calls.push(name);
        if (name === "HeadBucketCommand") throw s3Error("NoSuchBucket");
        if (name === "CreateBucketCommand") throw s3Error("BucketAlreadyOwnedByYou");
        return Promise.resolve({});
      }),
      "opendream-files",
      "opendream/files",
    );
    const result = await storage.put("org/space/a.txt", new Uint8Array([1]), "text/plain");
    expect(calls).toEqual(["HeadBucketCommand", "CreateBucketCommand", "PutObjectCommand"]);
    expect(result.size).toBe(1);
  });

  test("put maps bucket/endpoint failure to StorageUnavailableError, never a fake success", async () => {
    const storage = new S3FileStorage(
      fakeS3(() => {
        throw s3Error("AccessDenied");
      }),
      "opendream-files",
      "opendream/files",
    );
    await expect(storage.put("org/space/a.txt", new Uint8Array([1]), "text/plain")).rejects.toBeInstanceOf(
      StorageUnavailableError,
    );
  });

  test("InMemoryFileStorage.get throws StorageObjectNotFoundError for a missing key", async () => {
    const storage = new InMemoryFileStorage();
    await expect(storage.get("missing")).rejects.toBeInstanceOf(StorageObjectNotFoundError);
    await storage.put("present", new Uint8Array([7]), "text/plain");
    const object = await storage.get("present");
    expect(object.body).toEqual(new Uint8Array([7]));
  });
});
