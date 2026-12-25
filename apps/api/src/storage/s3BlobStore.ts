import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { storageKeys } from '@ia-foss/core';
import {
  stageAndHash,
  type BlobStat,
  type BlobStore,
  type PutOptions,
  type SealedBlob,
} from './blobStore.js';
import {
  StorageUnavailableError,
  consoleStorageFailureLog,
  describeStorageError,
  type StorageFailureLog,
} from './storageFailure.js';

export interface S3BlobStoreOptions {
  /** Custom endpoint for S3-compatible servers (Garage, Mega S4, R2…). Omit for AWS. */
  endpoint?: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Path-style addressing (`endpoint/bucket/key`) — required by Garage and most self-hosted S3. */
  forcePathStyle?: boolean;
  /** Local directory for staging incoming uploads while they are hashed. */
  stagingDir: string;
  /** Optional key prefix inside the bucket (no leading/trailing slash needed). */
  keyPrefix?: string;
  /** Where each failed call to the bucket is logged (see storageFailure.ts). Default: stderr. */
  onFailure?: StorageFailureLog;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
/** Multipart part size. 16 MiB × the S3 10 000-part cap ≈ 156 GiB per blob. */
const PART_SIZE = 16 * 1024 * 1024;

/**
 * S3-compatible blob store. Same contract and same key layout as the local adapter
 * (`blobs/<aa>/<bb>/<sha256>`), so the two are interchangeable and a bucket can be re-indexed from
 * its keys.
 *
 * `put` cannot stream straight to the bucket: the key IS the SHA-256, known only after the last
 * byte. So the stream is staged to local disk while hashing (the size limit is enforced there, before
 * anything is uploaded), then uploaded once under its content address — multipart for large blobs —
 * unless an object of that address and size already exists (dedup). The staging file is always
 * removed. Local staging needs free disk for the largest single upload in flight, not for the archive.
 *
 * A failed/aborted multipart upload is aborted by `lib-storage` (`leavePartsOnError: false`);
 * operators should still set a bucket lifecycle rule to expire incomplete multipart uploads, since a
 * crashed process cannot clean up after itself.
 */
/** How long one delete may take in all; well inside reclaimBlobs' transaction (150 s). */
export const DELETE_DEADLINE_MS = 60_000;

export class S3BlobStore implements BlobStore {
  readonly bucket: string;
  private readonly client: S3Client;
  private readonly stagingDir: string;
  private readonly keyPrefix: string;
  /** Where each failed call to the bucket is logged; the API sets its own logger here. */
  onFailure: StorageFailureLog;

  constructor(opts: S3BlobStoreOptions, client?: S3Client) {
    this.bucket = opts.bucket;
    this.stagingDir = opts.stagingDir;
    this.onFailure = opts.onFailure ?? consoleStorageFailureLog;
    const prefix = (opts.keyPrefix ?? '').replace(/^\/+|\/+$/g, '');
    this.keyPrefix = prefix ? `${prefix}/` : '';
    this.client =
      client ??
      new S3Client({
        endpoint: opts.endpoint || undefined,
        region: opts.region,
        forcePathStyle: opts.forcePathStyle ?? Boolean(opts.endpoint),
        credentials: { accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey },
        // Newer SDKs add CRC trailers to every request by default; several S3-compatible servers
        // reject or mishandle them. Integrity here is the content address itself.
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
        // Without these a storage that stops answering holds a request open for ever. The socket
        // timeout is how long the connection may stay silent, not a limit on a whole transfer
        // (`requestTimeout` would be that, and only warns unless told to throw).
        requestHandler: { connectionTimeout: 10_000, socketTimeout: 120_000 },
      });
  }

  /** Object key for a content address. Rejects anything that is not a lowercase hex SHA-256, so a
   *  caller-supplied string can never address an arbitrary key in the bucket. */
  private key(sha256: string): string {
    if (!SHA256_HEX.test(sha256)) throw new Error(`invalid blob address: ${sha256}`);
    return this.keyPrefix + storageKeys.blob(sha256);
  }

  /** The staging folder, for the clean-up at start (see sweepStaging). */
  get incomingDir(): string {
    return this.stagingDir;
  }

  /**
   * Run one call to the bucket. A failure is logged once (op, status, code), and one that may pass
   * by itself (5xx, timeout, network) becomes a StorageUnavailableError. "Not found" passes through
   * unlogged: it is an answer.
   */
  private async call<T>(op: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof StorageUnavailableError) throw err;
      // A missing bucket is not an ordinary "not found": nothing can be stored.
      const failure =
        describeStorageError(op, err) ?? (op === 'check' ? { op, status: 404, code: 'NoSuchBucket', outage: false } : null);
      if (!failure) throw err;
      try {
        this.onFailure(failure);
      } catch {
        // A logger that fails must not hide the storage's own error.
      }
      if (failure.outage) throw new StorageUnavailableError(failure, { cause: err });
      throw err;
    }
  }

  async put(input: Readable, opts?: PutOptions): Promise<SealedBlob> {
    const { stagingPath, sealed } = await stageAndHash(input, this.stagingDir, opts);
    try {
      const existing = await this.stat(sealed.sha256, 'put');
      // Same address AND same size ⇒ identical bytes already stored. A size mismatch means a
      // truncated object from an interrupted earlier write — overwrite it.
      if (existing && existing.size === sealed.size) return sealed;

      const upload = new Upload({
        client: this.client,
        params: {
          Bucket: this.bucket,
          Key: this.key(sealed.sha256),
          Body: createReadStream(stagingPath),
          ContentLength: sealed.size,
          ContentType: 'application/octet-stream',
        },
        partSize: PART_SIZE,
        queueSize: 4,
        leavePartsOnError: false,
      });
      await this.call('put', () => upload.done());

      // Verify what the bucket holds before reporting the blob as sealed: the database is about to
      // record this address as durable.
      const stored = await this.stat(sealed.sha256, 'put');
      if (!stored || stored.size !== sealed.size) {
        throw new Error(
          `blob upload verification failed for ${sealed.sha256}: expected ${sealed.size} bytes, bucket has ${stored ? stored.size : 'nothing'}`,
        );
      }
      return sealed;
    } finally {
      await fs.rm(stagingPath, { force: true });
    }
  }

  async get(sha256: string): Promise<Readable> {
    return this.read(sha256);
  }

  async getRange(sha256: string, start: number, end?: number): Promise<Readable> {
    // `end` is inclusive in both Node fs and the HTTP Range header.
    return this.read(sha256, `bytes=${start}-${end === undefined ? '' : end}`, 'getRange');
  }

  private async read(sha256: string, range?: string, op = 'get'): Promise<Readable> {
    try {
      const res = await this.call(op, () =>
        this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.key(sha256), Range: range })),
      );
      if (!res.Body) throw new Error(`blob not found: ${sha256}`);
      const body = res.Body as Readable;
      // The connection can also break while the bytes are coming, after the answer has begun: the
      // stream errors as it would anyway, and the failure is logged once, like any other.
      body.once('error', (err: NodeJS.ErrnoException) => {
        // Broken off by the reader (a visitor who left): not the storage's doing.
        if (err?.code === 'ERR_STREAM_PREMATURE_CLOSE' || err?.name === 'AbortError') return;
        const failure = describeStorageError(op, err) ?? { op, status: null, code: 'Unknown', outage: true };
        try {
          this.onFailure({ ...failure, status: failure.status, outage: true });
        } catch {
          // as in call()
        }
      });
      return body;
    } catch (err) {
      if (isNotFound(err)) throw new Error(`blob not found: ${sha256}`);
      throw err;
    }
  }

  /** Null ONLY when the object is definitely absent (404). Any other failure (auth, network, 5xx)
   *  throws, so an outage is never mistaken for "this blob does not exist". */
  async stat(sha256: string, op = 'stat'): Promise<BlobStat | null> {
    try {
      const res = await this.call(op, () =>
        this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: this.key(sha256) })),
      );
      return { sha256, size: res.ContentLength ?? 0 };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async delete(sha256: string): Promise<void> {
    // S3 DeleteObject is idempotent: deleting a missing key succeeds. The whole delete, retries
    // included, is broken off after DELETE_DEADLINE_MS: it is made under a lock that a database
    // transaction holds (see reclaimBlobs), and must not land after that lock has gone.
    await this.call('delete', () =>
      this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: this.key(sha256) }), {
        abortSignal: AbortSignal.timeout(DELETE_DEADLINE_MS),
      }),
    );
  }

  /** Startup/health probe: confirms the bucket exists and the credentials can reach it. */
  async check(signal?: AbortSignal): Promise<void> {
    await this.call('check', () =>
      this.client.send(new HeadBucketCommand({ Bucket: this.bucket }), signal ? { abortSignal: signal } : {}),
    );
  }

  destroy(): void {
    this.client.destroy();
  }
}

function isNotFound(err: unknown): boolean {
  // The same reading as the failure log's (a missing bucket answers 404 too, but is no missing blob).
  return describeStorageError('stat', err) === null;
}

/**
 * Build an {@link S3BlobStore} from the `S3_*` environment (the same variables `@ia-foss/core`
 * config reads). Fails fast with the list of missing variables rather than at the first upload.
 * Staging: `IA_BLOB_STAGING_DIR`, else `<IA_BLOB_DIR>/uploads/incoming`, else the OS temp dir.
 */
export function s3BlobStoreFromEnv(env: NodeJS.ProcessEnv = process.env): S3BlobStore {
  const get = (k: string) => env[k]?.trim() || '';
  const missing = ['S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'].filter(
    (k) => !get(k),
  );
  if (missing.length > 0) {
    throw new Error(`IA_BLOB_BACKEND=s3 requires ${missing.join(', ')}`);
  }
  const blobDir = get('IA_BLOB_DIR');
  const stagingDir =
    get('IA_BLOB_STAGING_DIR') ||
    (blobDir ? path.join(blobDir, 'uploads', 'incoming') : path.join(os.tmpdir(), 'ia-foss-staging'));
  const endpoint = get('S3_ENDPOINT');
  const pathStyle = get('S3_FORCE_PATH_STYLE');
  return new S3BlobStore({
    endpoint: endpoint || undefined,
    region: get('S3_REGION'),
    bucket: get('S3_BUCKET'),
    accessKeyId: get('S3_ACCESS_KEY_ID'),
    secretAccessKey: get('S3_SECRET_ACCESS_KEY'),
    forcePathStyle: pathStyle ? pathStyle === 'true' : undefined,
    stagingDir,
    keyPrefix: get('S3_KEY_PREFIX') || undefined,
  });
}
