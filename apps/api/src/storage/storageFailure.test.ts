import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import type { S3Client } from '@aws-sdk/client-s3';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@ia-foss/core';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { storageHealthHandler } from '../routes/storageHealth.js';
import { sweepStaging, type BlobStore } from './blobStore.js';
import { S3BlobStore } from './s3BlobStore.js';
import { StorageUnavailableError, describeStorageError, type StorageFailure } from './storageFailure.js';

// What the AWS SDK throws, by its shape.
const sdkError = (name: string, status?: number, extra: object = {}) =>
  Object.assign(new Error(name), { name, ...(status ? { $metadata: { httpStatusCode: status } } : {}), ...extra });
// MEGA S4 on 2026-12-21: every call, valid credentials, "500 InternalError".
const MEGA = sdkError('InternalError', 500);

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-storage-'));
  dirs.push(d);
  return d;
}

/** An S3BlobStore whose bucket answers every call with `err`; the failures it logged. */
async function failingStore(err: unknown): Promise<{ store: S3BlobStore; logged: StorageFailure[] }> {
  const logged: StorageFailure[] = [];
  const client = { send: async () => Promise.reject(err), destroy() {} } as unknown as S3Client;
  const store = new S3BlobStore(
    { bucket: 'b', region: 'r', accessKeyId: 'k', secretAccessKey: 's', stagingDir: await tmp(), onFailure: (f) => logged.push(f) },
    client,
  );
  return { store, logged };
}

describe('describeStorageError', () => {
  it('tells an outage (try again later) from a setup problem, and "not found" from both', () => {
    expect(describeStorageError('put', MEGA)).toEqual({ op: 'put', status: 500, code: 'InternalError', outage: true });
    expect(describeStorageError('get', sdkError('ServiceUnavailable', 503))).toMatchObject({ status: 503, outage: true });
    expect(describeStorageError('stat', sdkError('TimeoutError'))).toMatchObject({ status: null, code: 'TimeoutError', outage: true });
    expect(describeStorageError('stat', Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }))).toMatchObject({
      status: null,
      code: 'ECONNREFUSED',
      outage: true,
    });
    expect(describeStorageError('put', sdkError('AccessDenied', 403))).toEqual({ op: 'put', status: 403, code: 'AccessDenied', outage: false });
    expect(describeStorageError('stat', sdkError('NotFound', 404))).toBeNull();
    expect(describeStorageError('get', sdkError('NoSuchKey'))).toBeNull();
  });
});

describe('S3BlobStore when its bucket fails', () => {
  it('an outage: one log line per failed call, and StorageUnavailableError', async () => {
    const { store, logged } = await failingStore(MEGA);
    await expect(store.stat('a'.repeat(64))).rejects.toBeInstanceOf(StorageUnavailableError);
    await expect(store.get('a'.repeat(64))).rejects.toBeInstanceOf(StorageUnavailableError);
    await expect(store.check()).rejects.toBeInstanceOf(StorageUnavailableError);
    // An upload is staged, then the bucket refuses it: nothing is left in the staging folder.
    await expect(store.put(Readable.from([Buffer.from('bytes')]))).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(await fs.readdir(store.incomingDir)).toEqual([]);
    expect(logged).toEqual([
      { op: 'stat', status: 500, code: 'InternalError', outage: true },
      { op: 'get', status: 500, code: 'InternalError', outage: true },
      { op: 'check', status: 500, code: 'InternalError', outage: true },
      { op: 'put', status: 500, code: 'InternalError', outage: true },
    ]);
  });

  it('a setup problem is logged too, but keeps its own error; "not found" is an answer, not logged', async () => {
    const denied = await failingStore(sdkError('AccessDenied', 403));
    await expect(denied.store.stat('a'.repeat(64))).rejects.toMatchObject({ name: 'AccessDenied' });
    expect(denied.logged).toEqual([{ op: 'stat', status: 403, code: 'AccessDenied', outage: false }]);

    const absent = await failingStore(sdkError('NotFound', 404));
    expect(await absent.store.stat('a'.repeat(64))).toBeNull();
    expect(absent.logged).toEqual([]);
    // …except for the bucket itself: nothing can be stored without it.
    await expect(absent.store.check()).rejects.toMatchObject({ name: 'NotFound' });
    expect(absent.logged).toEqual([{ op: 'check', status: 404, code: 'NoSuchBucket', outage: false }]);
  });

  it('the line the API writes: level 50, event, op, status, code, outage', async () => {
    const { store } = await failingStore(MEGA);
    const lines: string[] = [];
    const app = buildServer(config(), { blobStore: store, repo: new InMemoryItemRepository() });
    // The API puts its own logger on a store it made; a test sets the same one by hand.
    const { pinoStorageFailureLog } = await import('./storageFailure.js');
    store.onFailure = pinoStorageFailureLog({ error: (obj, msg) => lines.push(JSON.stringify({ level: 50, ...obj, msg })) });
    await expect(store.stat('a'.repeat(64))).rejects.toThrow();
    expect(JSON.parse(lines[0]!)).toEqual({
      level: 50,
      event: 'storage_failure',
      op: 'stat',
      status: 500,
      code: 'InternalError',
      outage: true,
      msg: 'storage call failed',
    });
    await app.close();
  });
});

describe('sweepStaging', () => {
  it('removes staging files unchanged for a day; leaves younger ones (even empty) and anything else', async () => {
    const dir = await tmp();
    const now = Date.now();
    const file = async (name: string, bytes: number, hoursOld: number) => {
      await fs.writeFile(path.join(dir, name), Buffer.alloc(bytes));
      const t = new Date(now - hoursOld * 3_600_000);
      await fs.utimes(path.join(dir, name), t, t);
    };
    const id = (n: number) => `0000000${n}-cba4-4d0f-9332-3b4033cea93e`;
    await file(id(1), 0, 30); // an upload broken off before its first byte, a day ago
    await file(id(2), 5000, 25); // whole, never sent on (the process stopped)
    await file(id(3), 0, 2); // its first byte may still come
    await file(id(4), 5000, 1); // being copied to the bucket
    await file('notes.txt', 10, 100); // not a staging file: never touched
    expect(await sweepStaging(dir, { now })).toEqual({ removed: 2, kept: 2, bytes: 5000 });
    expect((await fs.readdir(dir)).sort()).toEqual([id(3), id(4), 'notes.txt']);
    expect(await sweepStaging(path.join(dir, 'none'), { now })).toEqual({ removed: 0, kept: 0, bytes: 0 });
  });
});

function config() {
  return loadConfig({
    IA_ENABLE_ZIP_DOWNLOAD: 'true',
    IA_BASE_URL: 'https://archive.example.org',
    IA_REPLAY_BASE_URL: 'https://replay.example.net',
    IA_DOWNLOAD_BASE_URL: 'https://dl.example.com',
    DATABASE_URL: 'postgresql://u:p@localhost:5432/ia',
    REDIS_URL: 'redis://localhost:6379',
    IA_AUTH_SECRET: 'x'.repeat(32),
    S3_BUCKET: 'ia',
    S3_ACCESS_KEY_ID: 'key',
    S3_SECRET_ACCESS_KEY: 'secret',
  });
}

describe('GET /healthz/storage', () => {
  function counted(fail: () => unknown) {
    let calls = 0;
    const store = { check: async () => { calls += 1; const e = fail(); if (e) throw e; } } as unknown as BlobStore;
    return { store, calls: () => calls };
  }

  it('200 while the storage answers; 503 with a short reason when not; asked at most every 30 s', async () => {
    let down: unknown = null;
    const { store, calls } = counted(() => down);
    const app = buildServer(config(), { blobStore: store, repo: new InMemoryItemRepository() });
    try {
      const ok = await app.inject({ method: 'GET', url: '/healthz/storage' });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ status: 'ok' });
      down = new StorageUnavailableError({ op: 'check', status: 500, code: 'InternalError', outage: true });
      // Within 30 s the answer is the one already given: the storage is not asked again.
      await Promise.all(Array.from({ length: 20 }, () => app.inject({ method: 'GET', url: '/healthz/storage' })));
      expect(calls()).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('says what the storage answered, never where it is; probes that arrive together share one call', async () => {
    let t = 0;
    const { store, calls } = counted(() => new StorageUnavailableError({ op: 'check', status: 500, code: 'InternalError', outage: true }));
    const handler = storageHealthHandler(store, { now: () => t });
    const reply = () => {
      const r = { code: 0, body: undefined as unknown, status(n: number) { r.code = n; return r; }, header() { return r; }, send(b: unknown) { r.body = b; return r; } };
      return r;
    };
    const [a, b] = [reply(), reply()];
    await Promise.all([handler(null, a as never), handler(null, b as never)]);
    expect(calls()).toBe(1);
    expect(a.code).toBe(503);
    expect(a.body).toEqual({ status: 'unavailable', reason: 'storage answered 500 InternalError', checked: '1970-01-01T00:00:00Z' });
    t = 30_000;
    await handler(null, reply() as never);
    expect(calls()).toBe(2);

    const silent = { check: () => new Promise(() => {}) } as unknown as BlobStore;
    const r = reply();
    await storageHealthHandler(silent, { timeoutMs: 20 })(null, r as never);
    expect(r.body).toMatchObject({ status: 'unavailable', reason: 'no answer within 0.02 s' });
  });
});

describe('uploads and downloads while the storage is down', () => {
  it('an S3 client is told 503 "storage unavailable" (and sends again later); a download gets 503 JSON', async () => {
    const { store } = await failingStore(MEGA);
    const keys = new InMemoryKeypairVerifier();
    keys.addKey('AK', 'SK', { role: 'admin' } as never);
    const repo = new InMemoryItemRepository();
    await repo.ensureItem({ identifier: 'there', mediatype: 'data', visibility: 'public', createIfAbsent: true });
    await repo.putFileRevision({ identifier: 'there', filename: 'f.bin', sha256: 'a'.repeat(64), md5: 'm', sha1: 's', size: 3n });
    const app = buildServer(config(), { blobStore: store, repo, keypairVerifier: keys });
    try {
      const put = await app.inject({
        method: 'PUT',
        url: '/there/new.bin',
        headers: { authorization: 'LOW AK:SK', 'content-type': 'application/octet-stream' },
        payload: Buffer.from('abc'),
      });
      expect(put.statusCode).toBe(503);
      expect(put.headers['x-ia-storage']).toBe('unavailable');
      expect(put.headers['retry-after']).toBe('60');
      expect(put.body).toContain('<Code>ServiceUnavailable</Code>');
      expect(put.body).toContain('storage is unavailable right now');

      const get = await app.inject({ method: 'GET', url: '/download/there/f.bin' });
      expect(get.statusCode).toBe(503);
      expect(get.headers['x-ia-storage']).toBe('unavailable');
      expect(get.json()).toMatchObject({ error: { code: 'STORAGE_UNAVAILABLE' } });

      // A ZIP of the item: a 503 that says so, not an archive that breaks off empty.
      const zip = await app.inject({ method: 'GET', url: '/compress/there' });
      expect(zip.statusCode).toBe(503);
      expect(zip.headers['x-ia-storage']).toBe('unavailable');

      // No item can be made at the health check's address.
      const reserved = await app.inject({
        method: 'PUT',
        url: '/healthz/x.bin',
        headers: { authorization: 'LOW AK:SK', 'content-type': 'application/octet-stream', 'x-archive-auto-make-bucket': '1' },
        payload: Buffer.from('abc'),
      });
      expect(reserved.statusCode).toBeGreaterThanOrEqual(400);
      expect(reserved.statusCode).toBeLessThan(500);
    } finally {
      await app.close();
    }
  });
});

describe('S3BlobStore: failures past the first call', () => {
  /** A bucket that answers each command by its name. */
  async function scripted(answers: Record<string, (input: Record<string, unknown>) => unknown>) {
    const logged: StorageFailure[] = [];
    const client = {
      config: {},
      send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        const answer = answers[cmd.constructor.name];
        if (!answer) throw new Error(`unexpected ${cmd.constructor.name}`);
        return answer(cmd.input);
      },
      destroy() {},
    } as unknown as S3Client;
    const store = new S3BlobStore(
      { bucket: 'b', region: 'r', accessKeyId: 'k', secretAccessKey: 's', stagingDir: await tmp(), onFailure: (f) => logged.push(f) },
      client,
    );
    return { store, logged };
  }

  it('the upload itself refused (the blob was not there yet): one line, StorageUnavailableError, nothing staged', async () => {
    const { store, logged } = await scripted({
      HeadObjectCommand: () => Promise.reject(sdkError('NotFound', 404)),
      PutObjectCommand: () => Promise.reject(MEGA),
    });
    await expect(store.put(Readable.from([Buffer.from('bytes')]))).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(logged).toEqual([{ op: 'put', status: 500, code: 'InternalError', outage: true }]);
    expect(await fs.readdir(store.incomingDir)).toEqual([]);
  });

  it('a connection that breaks while a file is read is logged once; a reader who leaves is not', async () => {
    const body = new Readable({ read() {} });
    const { store, logged } = await scripted({ GetObjectCommand: () => ({ Body: body }) });
    const got = await store.get('a'.repeat(64));
    got.on('error', () => {});
    got.destroy(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
    await new Promise((r) => setImmediate(r));
    expect(logged).toEqual([{ op: 'get', status: null, code: 'ECONNRESET', outage: true }]);

    const left = new Readable({ read() {} });
    const quiet = await scripted({ GetObjectCommand: () => ({ Body: left }) });
    const r = await quiet.store.get('a'.repeat(64));
    r.on('error', () => {});
    r.destroy(Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
    await new Promise((res) => setImmediate(res));
    expect(quiet.logged).toEqual([]);
  });

  it('a missing bucket is a failure on any call; a code that is not one is shown as Unknown', async () => {
    const { store, logged } = await scripted({ HeadObjectCommand: () => Promise.reject(sdkError('NoSuchBucket', 404)) });
    await expect(store.stat('a'.repeat(64))).rejects.toMatchObject({ name: 'NoSuchBucket' });
    expect(logged).toEqual([{ op: 'stat', status: 404, code: 'NoSuchBucket', outage: false }]);
    // Said in the S3 Code only, under a plain name: the same.
    const coded = await scripted({
      HeadObjectCommand: () => Promise.reject(Object.assign(new Error('x'), { Code: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } })),
    });
    await expect(coded.store.stat('a'.repeat(64))).rejects.toThrow();
    expect(describeStorageError('get', Object.assign(new Error('x'), { Code: 'bad <html> code', $metadata: { httpStatusCode: 502 } })))
      .toEqual({ op: 'get', status: 502, code: 'Unknown', outage: true });
  });
});

describe('a probe that hangs', () => {
  it('is broken off at the timeout, so hung probes cannot pile up', async () => {
    let aborted = false;
    const store = {
      check: (signal?: AbortSignal) =>
        new Promise((_, reject) => signal?.addEventListener('abort', () => ((aborted = true), reject(new Error('aborted'))))),
    } as unknown as BlobStore;
    const r = { body: undefined as unknown, status() { return r; }, header() { return r; }, send(b: unknown) { r.body = b; return r; } };
    await storageHealthHandler(store, { timeoutMs: 20 })(null, r as never);
    expect(aborted).toBe(true);
    expect(r.body).toMatchObject({ status: 'unavailable', reason: 'no answer within 0.02 s' });
  });
});
