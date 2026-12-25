import { Readable } from 'node:stream';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, signCompressToken, signDownloadToken } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';

/**
 * `/compress/{identifier}` — streaming ZIP of an item's ORIGINAL files (archive.org parity). Served
 * from the download path, anonymous, gated to `visibility==='public' && state==='active'`. Verifies
 * the ZIP wire shape (magic, headers), that only originals are included (a derivative is excluded),
 * and the 404s for private/absent/zero-original items. ZIP store mode keeps members uncompressed, so
 * entry names + bytes appear verbatim in the archive — the assertions rely on that.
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

// The /compress endpoint is an operator toggle (IA_ENABLE_ZIP_DOWNLOAD), default OFF. Every success
// case below must opt in; `baseEnv` (toggle unset ⇒ off) is reserved for the disabled-route test.
const enabledEnv = { ...baseEnv, IA_ENABLE_ZIP_DOWNLOAD: 'true' };

const ZIP_LOCAL_HEADER = Buffer.from([0x50, 0x4b, 0x03, 0x04]); // "PK\x03\x04"

const TRACKS: { name: string; body: Buffer }[] = [
  { name: '01_Tone_in_A_440Hz.wav', body: Buffer.from('AAAA-tone-A-contents') },
  { name: '02_Tone_in_C_523Hz.wav', body: Buffer.from('BBBB-tone-C-contents') },
  { name: '03_Tone_in_E_659Hz.wav', body: Buffer.from('CCCC-tone-E-contents') },
];

const roots: string[] = [];

/** Count non-overlapping occurrences of a 4-byte signature in a buffer. */
function countSig(buf: Buffer, sig: Buffer): number {
  let n = 0;
  let i = buf.indexOf(sig);
  while (i !== -1) {
    n += 1;
    i = buf.indexOf(sig, i + sig.length);
  }
  return n;
}

async function makeStore(): Promise<LocalFsBlobStore> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-zip-test-'));
  roots.push(dir);
  return new LocalFsBlobStore(dir);
}

/** Seed `demo-audio-sine-suite`: three ORIGINAL WAV tracks + one DERIVATIVE (must be excluded). */
async function seedAudio(
  repo: InMemoryItemRepository,
  store: LocalFsBlobStore,
  opts: { visibility?: 'public' | 'private'; withDerivative?: boolean; restricted?: boolean } = {},
): Promise<void> {
  await repo.ensureItem({
    identifier: 'demo-audio-sine-suite',
    mediatype: 'audio',
    visibility: opts.visibility ?? 'public',
    createIfAbsent: true,
    ...(opts.restricted ? { metadata: { 'access-restricted-item': ['true'] } } : {}),
  });
  for (const t of TRACKS) {
    const sealed = await store.put(Readable.from(t.body));
    await repo.putFileRevision({
      identifier: 'demo-audio-sine-suite',
      filename: t.name,
      source: 'original',
      sha256: sealed.sha256,
      md5: sealed.md5,
      sha1: sealed.sha1,
      size: BigInt(sealed.size),
    });
  }
  if (opts.withDerivative) {
    const sealed = await store.put(Readable.from(Buffer.from('ZZZZ-derivative-spectrogram')));
    await repo.putFileRevision({
      identifier: 'demo-audio-sine-suite',
      filename: 'derivatives/spectrogram.png',
      source: 'derivative',
      sha256: sealed.sha256,
      md5: sealed.md5,
      sha1: sealed.sha1,
      size: BigInt(sealed.size),
    });
  }
}

function makeServer(env: Record<string, string>, repo: InMemoryItemRepository, store: LocalFsBlobStore): FastifyInstance {
  return buildServer(loadConfig(env), {
    blobStore: store,
    repo,
    keypairVerifier: new InMemoryKeypairVerifier(),
  });
}

afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

describe('/compress/{id} — public item', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    const repo = new InMemoryItemRepository();
    const store = await makeStore();
    await seedAudio(repo, store, { withDerivative: true });
    app = makeServer(enabledEnv, repo, store);
  });

  it('streams a ZIP (200 + application/zip + attachment) of the three original tracks', async () => {
    const res = await app.inject({ method: 'GET', url: '/compress/demo-audio-sine-suite' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="demo-audio-sine-suite.zip"',
    );
    expect(res.headers['x-content-type-options']).toBe('nosniff');

    const buf = res.rawPayload;
    // Body starts with the ZIP local-file-header magic.
    expect(buf.subarray(0, 4).equals(ZIP_LOCAL_HEADER)).toBe(true);
    // Exactly three entries (one local header per member); the derivative is NOT included.
    expect(countSig(buf, ZIP_LOCAL_HEADER)).toBe(3);
    for (const t of TRACKS) {
      expect(buf.includes(t.name)).toBe(true);
      // store mode ⇒ member bytes are uncompressed, so the content appears verbatim.
      expect(buf.includes(t.body)).toBe(true);
    }
    expect(buf.includes('derivatives/spectrogram.png')).toBe(false);
  });
});

describe('/compress/{id} — authorization + edge cases', () => {
  it('a private item is an indistinguishable 404 (no auth path)', async () => {
    const repo = new InMemoryItemRepository();
    const store = await makeStore();
    await seedAudio(repo, store, { visibility: 'private' });
    const app = makeServer(enabledEnv, repo, store);
    const res = await app.inject({ method: 'GET', url: '/compress/demo-audio-sine-suite' });
    expect(res.statusCode).toBe(404);
  });

  it('with the operator toggle OFF, a public item is an indistinguishable 404 (no zip body)', async () => {
    const repo = new InMemoryItemRepository();
    const store = await makeStore();
    await seedAudio(repo, store, { withDerivative: true });
    // baseEnv leaves IA_ENABLE_ZIP_DOWNLOAD unset ⇒ default off.
    const app = makeServer(baseEnv, repo, store);
    const res = await app.inject({ method: 'GET', url: '/compress/demo-audio-sine-suite' });
    expect(res.statusCode).toBe(404);
    // Not a zip, and no archive bytes leaked — same shape as a missing item.
    expect(res.headers['content-type']).not.toBe('application/zip');
    expect(res.rawPayload.subarray(0, 4).equals(ZIP_LOCAL_HEADER)).toBe(false);
  });

  it('an absent identifier is 404', async () => {
    const repo = new InMemoryItemRepository();
    const store = await makeStore();
    const app = makeServer(enabledEnv, repo, store);
    const res = await app.inject({ method: 'GET', url: '/compress/no-such-item' });
    expect(res.statusCode).toBe(404);
  });

  it('an item with zero original files (derivatives only) is 404 — nothing to compress', async () => {
    const repo = new InMemoryItemRepository();
    const store = await makeStore();
    await repo.ensureItem({ identifier: 'deriv-only', mediatype: 'audio', visibility: 'public', createIfAbsent: true });
    const sealed = await store.put(Readable.from(Buffer.from('only-a-derivative')));
    await repo.putFileRevision({
      identifier: 'deriv-only',
      filename: 'derivatives/thumb.png',
      source: 'derivative',
      sha256: sealed.sha256,
      md5: sealed.md5,
      sha1: sealed.sha1,
      size: BigInt(sealed.size),
    });
    const app = makeServer(enabledEnv, repo, store);
    const res = await app.inject({ method: 'GET', url: '/compress/deriv-only' });
    expect(res.statusCode).toBe(404);
  });

  it('a restricted item (access-restricted-item) is 403 for an anonymous caller — public, so not a 404', async () => {
    const repo = new InMemoryItemRepository();
    const store = await makeStore();
    await seedAudio(repo, store, { restricted: true });
    const app = makeServer(enabledEnv, repo, store);
    const res = await app.inject({ method: 'GET', url: '/compress/demo-audio-sine-suite' });
    expect(res.statusCode).toBe(403);
    expect(res.headers['content-type']).not.toBe('application/zip');
    expect(res.rawPayload.subarray(0, 4).equals(ZIP_LOCAL_HEADER)).toBe(false);
  });

  it('a restricted item streams the ZIP with a valid compress token bound to the item', async () => {
    const repo = new InMemoryItemRepository();
    const store = await makeStore();
    await seedAudio(repo, store, { restricted: true });
    const app = makeServer(enabledEnv, repo, store);
    const token = signCompressToken(
      { identifier: 'demo-audio-sine-suite', exp: Math.floor(Date.now() / 1000) + 3600 },
      baseEnv.IA_AUTH_SECRET,
    );
    const res = await app.inject({
      method: 'GET',
      url: `/compress/demo-audio-sine-suite?token=${encodeURIComponent(token)}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.rawPayload.subarray(0, 4).equals(ZIP_LOCAL_HEADER)).toBe(true);
    expect(countSig(res.rawPayload, ZIP_LOCAL_HEADER)).toBe(3);
  });

  it('a restricted item rejects an expired compress token (403)', async () => {
    const repo = new InMemoryItemRepository();
    const store = await makeStore();
    await seedAudio(repo, store, { restricted: true });
    const app = makeServer(enabledEnv, repo, store);
    const token = signCompressToken(
      { identifier: 'demo-audio-sine-suite', exp: Math.floor(Date.now() / 1000) - 1 },
      baseEnv.IA_AUTH_SECRET,
    );
    const res = await app.inject({
      method: 'GET',
      url: `/compress/demo-audio-sine-suite?token=${encodeURIComponent(token)}`,
    });
    expect(res.statusCode).toBe(403);
  });

  it('a restricted item rejects a single-FILE download token — the ZIP needs a zip-scope token (403)', async () => {
    const repo = new InMemoryItemRepository();
    const store = await makeStore();
    await seedAudio(repo, store, { restricted: true });
    const app = makeServer(enabledEnv, repo, store);
    // A file-scope token (even for a real file, even literally named "__compress__") must NOT unlock
    // the whole-item ZIP: the two tokens live in disjoint signing scopes.
    const token = signDownloadToken(
      {
        identifier: 'demo-audio-sine-suite',
        filename: TRACKS[0]!.name,
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      baseEnv.IA_AUTH_SECRET,
    );
    const res = await app.inject({
      method: 'GET',
      url: `/compress/demo-audio-sine-suite?token=${encodeURIComponent(token)}`,
    });
    expect(res.statusCode).toBe(403);
  });

  it('a ?files= filter narrows to the named originals', async () => {
    const repo = new InMemoryItemRepository();
    const store = await makeStore();
    await seedAudio(repo, store);
    const app = makeServer(enabledEnv, repo, store);
    const res = await app.inject({
      method: 'GET',
      url: '/compress/demo-audio-sine-suite?files=01_Tone_in_A_440Hz.wav,03_Tone_in_E_659Hz.wav',
    });
    expect(res.statusCode).toBe(200);
    const buf = res.rawPayload;
    expect(countSig(buf, ZIP_LOCAL_HEADER)).toBe(2);
    expect(buf.includes('01_Tone_in_A_440Hz.wav')).toBe(true);
    expect(buf.includes('03_Tone_in_E_659Hz.wav')).toBe(true);
    expect(buf.includes('02_Tone_in_C_523Hz.wav')).toBe(false);
  });
});
