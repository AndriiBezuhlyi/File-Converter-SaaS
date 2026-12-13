import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { INFRA_CONFIG, type InfrastructureEnvironment } from '../config/infrastructure-config.js';
import type { InfrastructureDependency } from '../dependency.js';
import type { StoragePort } from './storage.port.js';

@Injectable()
export class StorageService implements InfrastructureDependency, StoragePort {
  readonly recoverableStartup = true;
  private available = false;
  private checked = false;
  private nextCheckAt = 0;
  private failures = 0;
  private checking: Promise<void> | undefined;
  private stopped = false;
  private readonly shutdown = new AbortController();
  readonly client: S3Client;
  constructor(@Inject(INFRA_CONFIG) private readonly config: InfrastructureEnvironment) {
    this.client = new S3Client({
      endpoint: config.S3_ENDPOINT,
      region: config.S3_REGION,
      forcePathStyle: config.S3_FORCE_PATH_STYLE,
      credentials: {
        accessKeyId: config.S3_ACCESS_KEY_ID,
        secretAccessKey: config.S3_SECRET_ACCESS_KEY,
      },
      maxAttempts: 2,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      requestHandler: {
        connectionTimeout: config.INFRA_TIMEOUT_MS,
        requestTimeout: config.INFRA_TIMEOUT_MS,
      },
    });
  }
  createKey(purpose: 'inputs' | 'outputs') {
    return `${purpose}/${randomUUID()}`;
  }
  private validateKey(key: string) {
    if (!/^(inputs|outputs)\/[a-f0-9-]{36}$/.test(key)) throw new Error('Invalid storage key.');
  }
  async start() {
    await this.check();
  }
  async check() {
    if (this.stopped) throw new Error('Storage stopped.');
    if (this.checking) return this.checking;
    if (Date.now() < this.nextCheckAt) {
      if (!this.available) throw new Error('Storage temporarily unavailable.');
      return;
    }
    this.checking = this.probe().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }
  private unavailable() {
    this.checked = true;
    this.available = false;
    this.failures = Math.min(this.failures + 1, 16);
    this.nextCheckAt =
      Date.now() +
      Math.min(
        this.config.STORAGE_FAILURE_BACKOFF_MAX_MS,
        this.config.STORAGE_FAILURE_BACKOFF_MS * 2 ** (this.failures - 1),
      );
  }
  private async probe() {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.config.S3_BUCKET }), {
        abortSignal: AbortSignal.any([
          this.shutdown.signal,
          AbortSignal.timeout(this.config.INFRA_TIMEOUT_MS),
        ]),
      });
      if (this.stopped) throw new Error('Storage stopped.');
      this.checked = true;
      this.available = true;
      this.failures = 0;
      this.nextCheckAt = Date.now() + this.config.STORAGE_CHECK_INTERVAL_MS;
    } catch {
      this.unavailable();
      throw new Error('Storage temporarily unavailable.');
    }
  }
  private signal() {
    return AbortSignal.any([
      this.shutdown.signal,
      AbortSignal.timeout(this.config.INFRA_TIMEOUT_MS),
    ]);
  }
  private async request<T>(operation: () => Promise<T>): Promise<T> {
    if (this.stopped) throw new Error('Storage stopped.');
    if (this.checked && !this.available) await this.check();
    try {
      return await operation();
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata
        ?.httpStatusCode;
      // Missing individual objects do not make the entire bucket unavailable.
      if (status === undefined || status === 403 || status === 429 || status >= 500)
        this.unavailable();
      throw error;
    }
  }
  async put(key: string, body: Readable | Uint8Array, contentType: string, sizeBytes: number) {
    this.validateKey(key);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0)
      throw new Error('Invalid storage size.');
    await this.request(() =>
      this.client.send(
        new PutObjectCommand({
          Bucket: this.config.S3_BUCKET,
          Key: key,
          Body: body,
          ContentType: contentType,
          ContentLength: sizeBytes,
          // No ACL, public URL, user-supplied bucket, filename-based key or presigned capability.
        }),
        { abortSignal: this.signal() },
      ),
    );
  }
  async get(key: string) {
    this.validateKey(key);
    const response = await this.request(() =>
      this.client.send(new GetObjectCommand({ Bucket: this.config.S3_BUCKET, Key: key }), {
        abortSignal: this.signal(),
      }),
    );
    if (!(response.Body instanceof Readable)) throw new Error('Storage object stream unavailable.');
    return {
      body: response.Body,
      sizeBytes: response.ContentLength,
      contentType: response.ContentType,
    };
  }
  async head(key: string) {
    this.validateKey(key);
    const response = await this.request(() =>
      this.client.send(new HeadObjectCommand({ Bucket: this.config.S3_BUCKET, Key: key }), {
        abortSignal: this.signal(),
      }),
    );
    return { sizeBytes: response.ContentLength, contentType: response.ContentType };
  }
  async remove(key: string) {
    this.validateKey(key);
    await this.request(() =>
      this.client.send(new DeleteObjectCommand({ Bucket: this.config.S3_BUCKET, Key: key }), {
        abortSignal: this.signal(),
      }),
    );
  }
  async list(prefix: 'inputs/' | 'outputs/', cursor?: string) {
    const result = await this.request(() =>
      this.client.send(
        new ListObjectsV2Command({
          Bucket: this.config.S3_BUCKET,
          Prefix: prefix,
          ContinuationToken: cursor,
          MaxKeys: 100,
        }),
        { abortSignal: this.signal() },
      ),
    );
    return {
      items: (result.Contents ?? []).flatMap((object) =>
        object.Key && object.LastModified && /^(inputs|outputs)\/[a-f0-9-]{36}$/.test(object.Key)
          ? [{ key: object.Key, modifiedAt: object.LastModified }]
          : [],
      ),
      cursor: result.NextContinuationToken,
    };
  }
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.shutdown.abort();
    this.client.destroy();
  }
}
