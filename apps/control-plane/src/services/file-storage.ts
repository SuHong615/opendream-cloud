// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { createHash } from "node:crypto";
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { AppContext } from "../context";

/**
 * Byte storage abstraction for CloudFile.
 *
 * The production adapter writes to S3/MinIO through the existing S3_* configuration. It never
 * returns a fake success: if object storage is not configured the adapter is unavailable and the
 * route refuses uploads. Tests may substitute the in-memory adapter so they exercise the full
 * metadata flow without talking to a bucket.
 *
 * Storage failures are raised as typed errors so the route can map them to the right HTTP status:
 * a missing object is a client-visible 404, while an unreachable bucket/endpoint is a server-side
 * 503 storage_unavailable and must never masquerade as "not found".
 */
export interface StoredObject {
  body: Uint8Array;
  contentType: string | undefined;
}

/** The requested object key does not exist in storage (maps to 404). */
export class StorageObjectNotFoundError extends Error {
  constructor(message = "object not found") {
    super(message);
    this.name = "StorageObjectNotFoundError";
  }
}

/** Object storage is unreachable / misconfigured / write failed (maps to 503). */
export class StorageUnavailableError extends Error {
  constructor(message = "object storage is unavailable") {
    super(message);
    this.name = "StorageUnavailableError";
  }
}

export interface FileStorage {
  readonly kind: "s3" | "memory";
  put(key: string, body: Uint8Array, contentType: string): Promise<{ size: number; sha256: string }>;
  get(key: string): Promise<StoredObject>;
  delete(key: string): Promise<void>;
}

function sha256Of(body: Uint8Array): string {
  return createHash("sha256").update(Buffer.from(body)).digest("hex");
}

function s3Client(ctx: AppContext): S3Client | undefined {
  const { env } = ctx;
  if (!env.S3_ENDPOINT || !env.S3_BUCKET || !env.S3_ACCESS_KEY || !env.S3_SECRET_KEY) return undefined;
  return new S3Client({
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
    credentials: { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY },
  });
}

function s3ErrorName(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const name = (error as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
}

/** GetObject on a missing key: S3/MinIO report `NoSuchKey`. */
function isObjectMissing(error: unknown): boolean {
  return s3ErrorName(error) === "NoSuchKey";
}

/** HeadBucket on a missing bucket: S3 reports `NotFound`, MinIO `NoSuchBucket`. */
function isBucketMissing(error: unknown): boolean {
  const name = s3ErrorName(error);
  return name === "NoSuchBucket" || name === "NotFound";
}

/** CreateBucket raced with another writer that already owns/created the bucket. */
function isBucketAlreadyExists(error: unknown): boolean {
  const name = s3ErrorName(error);
  return name === "BucketAlreadyOwnedByYou" || name === "BucketAlreadyExists";
}

export class S3FileStorage implements FileStorage {
  readonly kind = "s3" as const;
  private bucketReady: Promise<void> | undefined;

  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
    private readonly prefix: string,
  ) {}

  static fromContext(ctx: AppContext): S3FileStorage | undefined {
    const client = s3Client(ctx);
    if (!client) return undefined;
    return new S3FileStorage(client, ctx.env.S3_BUCKET!, ctx.env.S3_PREFIX.replace(/\/+$/u, ""));
  }

  private key(key: string): string {
    const base = this.prefix ? `${this.prefix}/` : "";
    return `${base}${key}`;
  }

  /** Lazily create the bucket once per adapter instance; a failure is not cached so it can retry. */
  private ensureBucket(): Promise<void> {
    if (this.bucketReady) return this.bucketReady;
    this.bucketReady = this.createBucketIfMissing().catch((error: unknown) => {
      this.bucketReady = undefined;
      throw error;
    });
    return this.bucketReady;
  }

  private async createBucketIfMissing(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return;
    } catch (error) {
      if (!isBucketMissing(error)) throw new StorageUnavailableError("object storage bucket is unreachable");
    }
    try {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    } catch (error) {
      // A concurrent writer may have created the bucket between HeadBucket and CreateBucket.
      if (!isBucketAlreadyExists(error)) throw new StorageUnavailableError("object storage bucket creation failed");
    }
  }

  async put(key: string, body: Uint8Array, contentType: string): Promise<{ size: number; sha256: string }> {
    try {
      await this.ensureBucket();
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: this.key(key),
          Body: body,
          ContentType: contentType,
        }),
      );
      return { size: body.byteLength, sha256: sha256Of(body) };
    } catch (error) {
      if (error instanceof StorageUnavailableError) throw error;
      throw new StorageUnavailableError("object storage write failed");
    }
  }

  async get(key: string): Promise<StoredObject> {
    try {
      const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.key(key) }));
      const bytes = await result.Body!.transformToByteArray();
      return { body: bytes, contentType: result.ContentType };
    } catch (error) {
      if (isObjectMissing(error)) throw new StorageObjectNotFoundError("object not found");
      throw new StorageUnavailableError("object storage read failed");
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: this.key(key) }));
    } catch (error) {
      if (error instanceof StorageUnavailableError) throw error;
      throw new StorageUnavailableError("object storage delete failed");
    }
  }
}

/** Test/dev adapter: bytes live in a Map. Used when S3 is not configured (local/test only). */
export class InMemoryFileStorage implements FileStorage {
  readonly kind = "memory" as const;
  private readonly objects = new Map<string, { body: Uint8Array; contentType: string }>();

  async put(key: string, body: Uint8Array, contentType: string): Promise<{ size: number; sha256: string }> {
    this.objects.set(key, { body, contentType });
    return { size: body.byteLength, sha256: sha256Of(body) };
  }

  async get(key: string): Promise<StoredObject> {
    const object = this.objects.get(key);
    if (!object) throw new StorageObjectNotFoundError("object not found");
    return { body: object.body, contentType: object.contentType };
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
}

export function fileStorageFor(ctx: AppContext): FileStorage | undefined {
  const s3 = S3FileStorage.fromContext(ctx);
  if (s3) return s3;
  // In-memory bytes are only available in explicit test mode. Production (or any non-test
  // environment) without S3_* configuration fails closed so uploads/downloads never fake success.
  if (ctx.env.NODE_ENV !== "test") return undefined;
  // The in-memory adapter must be shared per app instance: upload and download resolve the same
  // byte store, otherwise a per-call instance would make every just-uploaded file read back 404.
  let memory = memoryStores.get(ctx);
  if (!memory) {
    memory = new InMemoryFileStorage();
    memoryStores.set(ctx, memory);
  }
  return memory;
}

const memoryStores = new WeakMap<AppContext, InMemoryFileStorage>();
