import { Readable } from 'node:stream';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  loadConfig,
  signDownloadToken,
  signLockedFileToken,
  signStaffFileToken,
  storageKeys,
} from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';

/**
 * Download accounting on the file-bytes serve (CONTRACT §6, D-stats). Gated by
 * `config.stats.downloads`; when on, a full 200 serve FIRE-AND-FORGET increments
 * `item.downloadCount` + the per-file counter and (DB only) logs a download_event. Range/206
 * continuations never count, and a stats error must never break the serve.
 *
 * The DB-verified download_event row + persisted counters live in the DB-gated suite
 * (`download.db.test.ts`); here the in-memory repo verifies the gating, the once-per-request
 * counting, the Range exemption, and the failure-safety.
 */

const baseEnv = {
  IA_BASE_URL: 'https://archive.example.org',
  IA_REPLAY_BASE_URL: 'https://replay.example.net',
  IA_DOWNLOAD_BASE_URL: 'https://dl.example.com',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/ia',
  REDIS_URL: 'redis://localhost:6379',
  IA_AUTH_SECRET: 'x'.repeat(32),
  S3_BUCKET: 'ia',
  S3_ACCESS_KEY_ID: 'key',
  S3_SECRET_ACCESS_KEY: 'secret',
};

const roots: string[] = [];
const payload = Buffer.from('download-me bytes, enough for a range request');

async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 1000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

async function seed(repo: InMemoryItemRepository, blobStore: LocalFsBlobStore): Promise<void> {
  const sealed = await blobStore.put(Readable.from(payload));
  await repo.ensureItem({ identifier: 'dl', mediatype: 'data', visibility: 'public', createIfAbsent: true });
  await repo.putFileRevision({
    identifier: 'dl',
    filename: 'file.bin',
    sha256: sealed.sha256,
    md5: sealed.md5,
    sha1: sealed.sha1,
    size: BigInt(sealed.size),
  });
}

async function makeServer(
  env: Record<string, string>,
  repo: InMemoryItemRepository,
): Promise<FastifyInstance> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-dl-test-'));
  roots.push(dir);
  const blobStore = new LocalFsBlobStore(dir);
  await seed(repo, blobStore);
  return buildServer(loadConfig(env), {
    blobStore,
    repo,
    keypairVerifier: new InMemoryKeypairVerifier(),
  });
}

afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

describe('download stats — toggle OFF', () => {
  let app: FastifyInstance;
  let repo: InMemoryItemRepository;

  beforeEach(async () => {
    repo = new InMemoryItemRepository();
    app = await makeServer(baseEnv, repo); // IA_STATS_DOWNLOADS unset ⇒ off
  });

  it('serves the bytes and writes no counters', async () => {
    const res = await app.inject({ method: 'GET', url: '/download/dl/file.bin' });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(payload)).toBe(true);
    // Give any (erroneous) fire-and-forget a chance to run, then assert nothing moved.
    await new Promise((r) => setTimeout(r, 50));
    const item = await repo.getItem('dl');
    expect(item!.downloadCount).toBe(0);
    expect(item!.files.get('file.bin')!.downloadCount).toBe(0);
  });
});

describe('download stats — toggle ON', () => {
  let app: FastifyInstance;
  let repo: InMemoryItemRepository;

  beforeEach(async () => {
    repo = new InMemoryItemRepository();
    app = await makeServer({ ...baseEnv, IA_STATS_DOWNLOADS: 'true' }, repo);
  });

  it('a full 200 serve increments the item + per-file counters exactly once', async () => {
    const res = await app.inject({ method: 'GET', url: '/download/dl/file.bin' });
    expect(res.statusCode).toBe(200);
    expect(await waitFor(async () => (await repo.getItem('dl'))!.downloadCount === 1)).toBe(true);
    expect((await repo.getItem('dl'))!.files.get('file.bin')!.downloadCount).toBe(1);

    // A second full download counts again (once per request).
    await app.inject({ method: 'GET', url: '/download/dl/file.bin' });
    expect(await waitFor(async () => (await repo.getItem('dl'))!.downloadCount === 2)).toBe(true);
  });

  it('a Range/206 continuation is NOT counted', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/download/dl/file.bin',
      headers: { range: 'bytes=0-3' },
    });
    expect(res.statusCode).toBe(206);
    await new Promise((r) => setTimeout(r, 50));
    expect((await repo.getItem('dl'))!.downloadCount).toBe(0);
  });
});

describe('download stats — HEAD + failed-open exclusion (STATS-04)', () => {
  let repo: InMemoryItemRepository;
  let app: FastifyInstance;

  beforeEach(async () => {
    repo = new InMemoryItemRepository();
    app = await makeServer({ ...baseEnv, IA_STATS_DOWNLOADS: 'true' }, repo);
  });

  it('a HEAD request is NOT counted (no body delivered)', async () => {
    const res = await app.inject({ method: 'HEAD', url: '/download/dl/file.bin' });
    expect(res.statusCode).toBe(200);
    // Give any (erroneous) fire-and-forget a chance to run, then assert nothing moved.
    await new Promise((r) => setTimeout(r, 50));
    expect((await repo.getItem('dl'))!.downloadCount).toBe(0);
    expect((await repo.getItem('dl'))!.files.get('file.bin')!.downloadCount).toBe(0);
  });

  it('a failed blob open (after the existence + stat checks) records nothing', async () => {
    // stat() resolves (the blob exists) but get() throws — i.e. the actual 200-body open fails after
    // the old counting point. The count must run only after a successful open, so nothing is recorded.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-dl-fail-'));
    roots.push(dir);
    const base = new LocalFsBlobStore(dir);
    const failRepo = new InMemoryItemRepository();
    await seed(failRepo, base);
    class FailingGetBlobStore extends LocalFsBlobStore {
      override get(): Promise<Readable> {
        return Promise.reject(new Error('blob open failed'));
      }
    }
    const failing = new FailingGetBlobStore(dir);
    const failApp = buildServer(loadConfig({ ...baseEnv, IA_STATS_DOWNLOADS: 'true' }), {
      blobStore: failing,
      repo: failRepo,
      keypairVerifier: new InMemoryKeypairVerifier(),
    });
    const res = await failApp.inject({ method: 'GET', url: '/download/dl/file.bin' });
    expect(res.statusCode).toBe(500); // the open failure surfaces as a 5xx, not a 200 serve
    await new Promise((r) => setTimeout(r, 50));
    expect((await failRepo.getItem('dl'))!.downloadCount).toBe(0);
  });
});

describe('download stats — stream errors AFTER get() resolves (REINSPECT-02)', () => {
  it('a blob whose read stream errors mid-serve records NO count; a clean GET still counts once', async () => {
    // The production hazard: `LocalFsBlobStore.get` returns a `createReadStream` BEFORE the fd open
    // resolves, so a DIRECTORY at the blob path lets `stat()` AND `get()` succeed while the stream
    // then emits EISDIR mid-serve. The old "count right after get() resolves" counted this phantom
    // download; the fix counts only on a completed response, so nothing is recorded here.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-dl-dirblob-'));
    roots.push(dir);
    const store = new LocalFsBlobStore(dir);
    const repo = new InMemoryItemRepository();
    const fakeSha = 'a'.repeat(64);
    await repo.ensureItem({ identifier: 'dl', mediatype: 'data', visibility: 'public', createIfAbsent: true });
    await repo.putFileRevision({ identifier: 'dl', filename: 'file.bin', sha256: fakeSha, md5: 'm', sha1: 's', size: 10n });
    // Put a DIRECTORY where the blob bytes should live.
    await fs.mkdir(path.join(dir, storageKeys.blob(fakeSha)), { recursive: true });

    const app = buildServer(loadConfig({ ...baseEnv, IA_STATS_DOWNLOADS: 'true' }), {
      blobStore: store,
      repo,
      keypairVerifier: new InMemoryKeypairVerifier(),
    });
    const res = await app.inject({ method: 'GET', url: '/download/dl/file.bin' });
    expect(res.statusCode).not.toBe(206); // the serve did not complete as a normal 200 body
    // Give any (erroneous) fire-and-forget a chance to run, then assert nothing moved.
    await new Promise((r) => setTimeout(r, 100));
    expect((await repo.getItem('dl'))!.downloadCount).toBe(0);
    expect((await repo.getItem('dl'))!.files.get('file.bin')!.downloadCount).toBe(0);
    await app.close();

    // Control: a clean successful GET (real bytes) DOES count exactly once — the completion hook did
    // not break the success path.
    const okRepo = new InMemoryItemRepository();
    const okApp = await makeServer({ ...baseEnv, IA_STATS_DOWNLOADS: 'true' }, okRepo);
    const okRes = await okApp.inject({ method: 'GET', url: '/download/dl/file.bin' });
    expect(okRes.statusCode).toBe(200);
    expect(await waitFor(async () => (await okRepo.getItem('dl'))!.downloadCount === 1)).toBe(true);
    expect((await okRepo.getItem('dl'))!.files.get('file.bin')!.downloadCount).toBe(1);
    await okApp.close();
  });
});

describe('download — access-restricted items (login-gated, signed tokens)', () => {
  const SECRET = baseEnv.IA_AUTH_SECRET; // 'x'.repeat(32)

  async function makeRestricted(): Promise<{ app: FastifyInstance }> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-dl-restricted-'));
    roots.push(dir);
    const blobStore = new LocalFsBlobStore(dir);
    const repo = new InMemoryItemRepository();
    const sealed = await blobStore.put(Readable.from(payload));
    await repo.ensureItem({
      identifier: 'locked',
      mediatype: 'data',
      visibility: 'public',
      createIfAbsent: true,
      metadata: { 'access-restricted-item': ['true'] },
    });
    await repo.putFileRevision({
      identifier: 'locked',
      filename: 'secret.bin',
      sha256: sealed.sha256,
      md5: sealed.md5,
      sha1: sealed.sha1,
      size: BigInt(sealed.size),
    });
    const app = buildServer(loadConfig(baseEnv), {
      blobStore,
      repo,
      keypairVerifier: new InMemoryKeypairVerifier(),
    });
    return { app };
  }

  const nowSec = (): number => Math.floor(Date.now() / 1000);

  it('403s an anonymous request for a restricted file (not a 404 — the item is public)', async () => {
    const { app } = await makeRestricted();
    const res = await app.inject({ method: 'GET', url: '/download/locked/secret.bin' });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('serves the bytes with a valid signed token', async () => {
    const { app } = await makeRestricted();
    const token = signDownloadToken(
      { identifier: 'locked', filename: 'secret.bin', exp: nowSec() + 3600 },
      SECRET,
    );
    const res = await app.inject({
      method: 'GET',
      url: `/download/locked/secret.bin?token=${encodeURIComponent(token)}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(payload)).toBe(true);
    await app.close();
  });

  it('403s an expired token', async () => {
    const { app } = await makeRestricted();
    const token = signDownloadToken(
      { identifier: 'locked', filename: 'secret.bin', exp: nowSec() - 1 },
      SECRET,
    );
    const res = await app.inject({
      method: 'GET',
      url: `/download/locked/secret.bin?token=${encodeURIComponent(token)}`,
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('403s a token minted for a different file (binding is per-file)', async () => {
    const { app } = await makeRestricted();
    const token = signDownloadToken(
      { identifier: 'locked', filename: 'other.bin', exp: nowSec() + 3600 },
      SECRET,
    );
    const res = await app.inject({
      method: 'GET',
      url: `/download/locked/secret.bin?token=${encodeURIComponent(token)}`,
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });
});

describe('download stats — failure safety', () => {
  it('a stats-write failure never breaks the byte serve', async () => {
    // A repo whose recordDownload always rejects — the serve must still return 200 + the bytes.
    class ThrowingRepo extends InMemoryItemRepository {
      override async recordDownload(): Promise<void> {
        throw new Error('stats backend exploded');
      }
    }
    const repo = new ThrowingRepo();
    const app = await makeServer({ ...baseEnv, IA_STATS_DOWNLOADS: 'true' }, repo);
    const res = await app.inject({ method: 'GET', url: '/download/dl/file.bin' });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(payload)).toBe(true);
  });
});

describe("download — the owner's link to a file of their own private item", () => {
  const SECRET = baseEnv.IA_AUTH_SECRET;
  const nowSec = (): number => Math.floor(Date.now() / 1000);

  async function makePrivate(
    metadata: Record<string, string[]> = {},
    visibility: 'private' | 'public' = 'private',
  ): Promise<FastifyInstance> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-dl-private-'));
    roots.push(dir);
    const blobStore = new LocalFsBlobStore(dir);
    const repo = new InMemoryItemRepository();
    for (const identifier of ['mine', 'other']) {
      await repo.ensureItem({ identifier, mediatype: 'data', visibility, createIfAbsent: true, metadata });
      for (const filename of ['a.bin', 'b.bin']) {
        const sealed = await blobStore.put(Readable.from(payload));
        await repo.putFileRevision({
          identifier,
          filename,
          sha256: sealed.sha256,
          md5: sealed.md5,
          sha1: sealed.sha1,
          size: BigInt(sealed.size),
        });
      }
    }
    return buildServer(loadConfig(baseEnv), {
      blobStore,
      repo,
      keypairVerifier: new InMemoryKeypairVerifier(),
    });
  }
  const link = (identifier: string, filename: string, exp = nowSec() + 3600): string =>
    encodeURIComponent(signLockedFileToken({ identifier, filename, exp }, SECRET));
  const get = (app: FastifyInstance, url: string) => app.inject({ method: 'GET', url });

  it('stays "not found" without a link, and opens with one', async () => {
    const app = await makePrivate();
    expect((await get(app, '/download/mine/a.bin')).statusCode).toBe(404);
    const res = await get(app, `/download/mine/a.bin?token=${link('mine', 'a.bin')}`);
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(payload)).toBe(true);
    // never to be kept by a browser or a cache: a copy would outlive the link
    expect(res.headers['cache-control']).toBe('private, no-store');
    const part = await app.inject({
      method: 'GET',
      url: `/download/mine/a.bin?token=${link('mine', 'a.bin')}`,
      headers: { range: 'bytes=0-1' },
    });
    expect(part.statusCode).toBe(206);
    expect(part.headers['cache-control']).toBe('private, no-store');
    await app.close();
  });

  it('opens only the one file of the one item it was made for', async () => {
    const app = await makePrivate();
    const t = link('mine', 'a.bin');
    expect((await get(app, `/download/mine/b.bin?token=${t}`)).statusCode).toBe(404);
    expect((await get(app, `/download/other/a.bin?token=${t}`)).statusCode).toBe(404);
    expect((await get(app, `/metadata/mine?token=${t}`)).json()).toEqual({});
    await app.close();
  });

  it('refuses an expired link, a tampered one, and a sign-in link used in its place', async () => {
    const app = await makePrivate();
    const expired = link('mine', 'a.bin', nowSec() - 1);
    expect((await get(app, `/download/mine/a.bin?token=${expired}`)).statusCode).toBe(404);
    const tampered = link('mine', 'a.bin').replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
    expect((await get(app, `/download/mine/a.bin?token=${tampered}`)).statusCode).toBe(404);
    const signIn = encodeURIComponent(
      signDownloadToken({ identifier: 'mine', filename: 'a.bin', exp: nowSec() + 3600 }, SECRET),
    );
    expect((await get(app, `/download/mine/a.bin?token=${signIn}`)).statusCode).toBe(404);
    await app.close();
  });

  it('also opens a private item whose files need sign-in or are locked', async () => {
    const app = await makePrivate({ 'access-restricted-item': ['true'] });
    expect((await get(app, `/download/mine/a.bin?token=${link('mine', 'a.bin')}`)).statusCode).toBe(200);
    await app.close();
  });

  it('a staff link opens one file of a private item, and nothing on a public one', async () => {
    const staff = (identifier: string, filename: string, exp = nowSec() + 300): string =>
      encodeURIComponent(signStaffFileToken({ identifier, filename, exp }, SECRET));
    const app = await makePrivate({ 'access-restricted-item': ['true'] });
    const ok = await get(app, `/download/mine/a.bin?token=${staff('mine', 'a.bin')}`);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('private, no-store');
    expect((await get(app, `/download/mine/b.bin?token=${staff('mine', 'a.bin')}`)).statusCode).toBe(404);
    expect((await get(app, `/download/mine/a.bin?token=${staff('mine', 'a.bin', nowSec() - 1)}`)).statusCode).toBe(404);
    await app.close();
    const pub = await makePrivate({ 'access-restricted-item': ['true'] }, 'public');
    expect((await get(pub, `/download/mine/a.bin?token=${staff('mine', 'a.bin')}`)).statusCode).toBe(403);
    await pub.close();
  });

  it('means nothing extra on a public item', async () => {
    const app = await makePrivate({ 'access-restricted-item': ['true'] }, 'public');
    // the file needs sign-in; an owner link is not a sign-in link
    expect((await get(app, `/download/mine/a.bin?token=${link('mine', 'a.bin')}`)).statusCode).toBe(403);
    await app.close();
  });
});
