import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BlobSizeLimitError, createBlobStore, LocalFsBlobStore } from './blobStore.js';
import { S3BlobStore, s3BlobStoreFromEnv } from './s3BlobStore.js';
import { loadConfig } from '@ia-foss/core';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { InMemoryItemRepository } from '../repo/memory.js';

const hex = (alg: string, b: Buffer) => createHash(alg).update(b).digest('hex');
async function collect(s: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of s) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
  return Buffer.concat(chunks);
}

describe('createBlobStore backend selection', () => {
  it('defaults to the local adapter even when S3_* is set', () => {
    const store = createBlobStore({
      IA_BLOB_DIR: '/tmp/x',
      S3_BUCKET: 'b',
      S3_REGION: 'r',
      S3_ACCESS_KEY_ID: 'k',
      S3_SECRET_ACCESS_KEY: 's',
    });
    expect(store).toBeInstanceOf(LocalFsBlobStore);
  });

  it('selects S3 only on IA_BLOB_BACKEND=s3', () => {
    const store = createBlobStore({
      IA_BLOB_BACKEND: 's3',
      S3_BUCKET: 'b',
      S3_REGION: 'r',
      S3_ACCESS_KEY_ID: 'k',
      S3_SECRET_ACCESS_KEY: 's',
    });
    expect(store).toBeInstanceOf(S3BlobStore);
    (store as S3BlobStore).destroy();
  });

  it('names the missing variables', () => {
    expect(() => s3BlobStoreFromEnv({ IA_BLOB_BACKEND: 's3', S3_BUCKET: 'b' })).toThrow(
      /S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY/,
    );
  });

  it('rejects an unknown backend', () => {
    expect(() => createBlobStore({ IA_BLOB_BACKEND: 'gcs' })).toThrow(/"local" or "s3"/);
  });
});

/**
 * Live round-trip against a real S3-compatible endpoint (Garage in dev). Opt-in:
 *   TEST_S3_ENDPOINT, TEST_S3_BUCKET, TEST_S3_ACCESS_KEY_ID, TEST_S3_SECRET_ACCESS_KEY
 *   [TEST_S3_REGION=garage]
 * Every object is written under a unique throwaway key prefix and removed afterwards.
 */
const E = process.env;
const live = Boolean(
  E.TEST_S3_ENDPOINT && E.TEST_S3_BUCKET && E.TEST_S3_ACCESS_KEY_ID && E.TEST_S3_SECRET_ACCESS_KEY,
);
const describeS3 = live ? describe : describe.skip;

describeS3('S3BlobStore (live endpoint)', () => {
  let store: S3BlobStore;
  let stagingDir: string;
  const written: string[] = [];

  beforeAll(async () => {
    stagingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-s3test-'));
    store = new S3BlobStore({
      endpoint: E.TEST_S3_ENDPOINT,
      region: E.TEST_S3_REGION || 'garage',
      bucket: E.TEST_S3_BUCKET!,
      accessKeyId: E.TEST_S3_ACCESS_KEY_ID!,
      secretAccessKey: E.TEST_S3_SECRET_ACCESS_KEY!,
      forcePathStyle: true,
      stagingDir,
      keyPrefix: `test-${randomUUID()}`,
    });
    await store.check();
  });

  afterAll(async () => {
    for (const sha of written) await store.delete(sha);
    store.destroy();
    await fs.rm(stagingDir, { recursive: true, force: true });
  });

  it('seals a stream at its content address and reads it back', async () => {
    const body = Buffer.from('hello, object storage\n');
    const sealed = await store.put(Readable.from([body.subarray(0, 5), body.subarray(5)]));
    written.push(sealed.sha256);
    expect(sealed).toEqual({
      sha256: hex('sha256', body),
      sha1: hex('sha1', body),
      md5: hex('md5', body),
      size: body.length,
    });
    expect(await store.stat(sealed.sha256)).toEqual({ sha256: sealed.sha256, size: body.length });
    expect(await collect(await store.get(sealed.sha256))).toEqual(body);
    expect(await fs.readdir(stagingDir)).toEqual([]); // staging file removed
  });

  it('range reads use an inclusive end, and an open end reads to EOF', async () => {
    const body = Buffer.from('0123456789');
    const { sha256 } = await store.put(Readable.from([body]));
    written.push(sha256);
    expect((await collect(await store.getRange(sha256, 2, 5))).toString()).toBe('2345');
    expect((await collect(await store.getRange(sha256, 7))).toString()).toBe('789');
  });

  it('is idempotent by address (second put dedups)', async () => {
    const body = randomBytes(4096);
    const a = await store.put(Readable.from([body]));
    const b = await store.put(Readable.from([body]));
    written.push(a.sha256);
    expect(b).toEqual(a);
    expect(await collect(await store.get(a.sha256))).toEqual(body);
  });

  it('round-trips a multipart-sized blob (> one 16 MiB part)', async () => {
    const body = randomBytes(20 * 1024 * 1024);
    const sealed = await store.put(Readable.from([body]));
    written.push(sealed.sha256);
    expect(sealed.size).toBe(body.length);
    const back = await collect(await store.get(sealed.sha256));
    expect(hex('sha256', back)).toBe(sealed.sha256);
    const tail = await collect(await store.getRange(sealed.sha256, body.length - 10));
    expect(tail).toEqual(body.subarray(body.length - 10));
  }, 120_000);

  it('aborts an over-limit upload and stores nothing', async () => {
    const body = randomBytes(2048);
    await expect(store.put(Readable.from([body]), { limitBytes: 1024 })).rejects.toBeInstanceOf(
      BlobSizeLimitError,
    );
    expect(await store.stat(hex('sha256', body))).toBeNull();
    expect(await fs.readdir(stagingDir)).toEqual([]);
  });

  it('reports a missing blob as null / "blob not found", and delete is idempotent', async () => {
    const sha = hex('sha256', randomBytes(16));
    expect(await store.stat(sha)).toBeNull();
    await expect(store.get(sha)).rejects.toThrow(/blob not found/);
    await expect(store.getRange(sha, 0, 3)).rejects.toThrow(/blob not found/);
    await expect(store.delete(sha)).resolves.toBeUndefined();
  });

  it('serves an item file over HTTP from the bucket (200, Range 206, HEAD without a body fetch)', async () => {
    const body = randomBytes(64 * 1024);
    const sealed = await store.put(Readable.from([body]));
    written.push(sealed.sha256);
    const repo = new InMemoryItemRepository();
    await repo.ensureItem({ identifier: 's3dl', mediatype: 'data', visibility: 'public', createIfAbsent: true });
    await repo.putFileRevision({
      identifier: 's3dl',
      filename: 'file.bin',
      sha256: sealed.sha256,
      md5: sealed.md5,
      sha1: sealed.sha1,
      size: BigInt(sealed.size),
    });
    let opens = 0;
    const counting = Object.create(store) as S3BlobStore;
    counting.get = async (sha) => ((opens += 1), store.get(sha));
    counting.getRange = async (sha, a, b) => ((opens += 1), store.getRange(sha, a, b));
    const app = await buildServer(
      loadConfig({
        IA_BASE_URL: 'https://archive.example.org',
        IA_REPLAY_BASE_URL: 'https://replay.example.net',
        IA_DOWNLOAD_BASE_URL: 'https://dl.example.com',
        DATABASE_URL: 'postgresql://u:p@localhost:5432/ia',
        REDIS_URL: 'redis://localhost:6379',
        IA_AUTH_SECRET: 'x'.repeat(32),
        S3_BUCKET: 'ia',
        S3_ACCESS_KEY_ID: 'key',
        S3_SECRET_ACCESS_KEY: 'secret',
      }),
      { blobStore: counting, repo, keypairVerifier: new InMemoryKeypairVerifier() },
    );
    try {
      const full = await app.inject({ method: 'GET', url: '/download/s3dl/file.bin' });
      expect(full.statusCode).toBe(200);
      expect(full.rawPayload.equals(body)).toBe(true);

      const part = await app.inject({
        method: 'GET',
        url: '/download/s3dl/file.bin',
        headers: { range: 'bytes=100-199' },
      });
      expect(part.statusCode).toBe(206);
      expect(part.headers['content-range']).toBe(`bytes 100-199/${body.length}`);
      expect(part.rawPayload.equals(body.subarray(100, 200))).toBe(true);
      expect(opens).toBe(2);

      const head = await app.inject({ method: 'HEAD', url: '/download/s3dl/file.bin' });
      expect(head.statusCode).toBe(200);
      expect(head.headers['content-length']).toBe(String(body.length));
      expect(opens).toBe(2); // HEAD answered from stat alone — the object was not fetched
    } finally {
      await app.close();
    }
  });

  it('refuses anything that is not a hex SHA-256 as an address', async () => {
    await expect(store.stat('../../etc/passwd')).rejects.toThrow(/invalid blob address/);
    await expect(store.get('A'.repeat(64))).rejects.toThrow(/invalid blob address/);
  });
});
