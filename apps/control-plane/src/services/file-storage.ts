// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { createHash } from "node:crypto";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { AppContext } from "../context";

/**
 * Byte storage abstraction for CloudFile.
 *
 * The production adapter writes to S3/MinIO through the existing S3_* configuration. It never
 * returns a fake success: if object storage is not configured the adapter is unavailable and the
 * route refuses uploads. Tests may substitute the in-memory adapter so they exercise the full
 * metadata flow without talking to a bucket.
 */
export interface StoredObject {
  body: Uint8Array;
  contentType: string | undefined;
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

export class S3FileStorage implements FileStorage {
  readonly kind = "s3" as const;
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

  async put(key: string, body: Uint8Array, contentType: string): Promise<{ size: number; sha256: string }> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.key(key),
        Body: body,
        ContentType: contentType,
      }),
    );
    return { size: body.byteLength, sha256: sha256Of(body) };
  }

  async get(key: string): Promise<StoredObject> {
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.key(key) }));
    const bytes = await result.Body!.transformToByteArray();
    return { body: bytes, contentType: result.ContentType };
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: this.key(key) }));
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
    if (!object) throw new Error("object not found");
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
