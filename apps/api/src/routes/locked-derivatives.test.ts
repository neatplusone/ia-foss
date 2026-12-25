import { Readable } from 'node:stream';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadConfig, signDownloadToken, signLockedFileToken } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';

/**
 * A per-file lock covers what was MADE FROM the locked file. Locking `talk.webm` must also close its
 * re-encoded copies, still frames and the item thumbnail made from a locked picture, on every surface
 * that hands out bytes: /download, the S3-style GET, the ZIP and the thumbnail redirect. The owner,
 * staff and a signed link for exactly that file keep working.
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
  IA_ENABLE_ZIP_DOWNLOAD: 'true',
};
const SECRET = baseEnv.IA_AUTH_SECRET;

const AUTH_A = 'LOW AK_A:SK_A';
const AUTH_B = 'LOW AK_B:SK_B';
const AUTH_ADMIN = 'LOW AK_ADMIN:SK_ADMIN';
const AUTH_MOD = 'LOW AK_MOD:SK_MOD';

const roots: string[] = [];
const payload = Buffer.from('bytes that only the owner of the locked file should ever receive');

let app: FastifyInstance;
let repo: InMemoryItemRepository;
let sealed: { sha256: string; md5: string; sha1: string; size: number };

/** Made from a locked file: must be refused to everyone but the owner / staff / a signed link. */
const CLOSED = [
  'talk.webm', // locked by name
  'talk.mp4', // our own copy: lineage says it came from talk.webm
  'web-copy.mp4', // lineage only: nothing in the name ties it to talk.webm
  'talk.ia.mp4', // imported copy, no lineage: same base name
  'talk.ogv',
  'talk_thumb.jpg',
  'lk.thumbs/talk_000001.jpg', // imported still frame, no lineage
  'cover.png', // locked by name
  '__ia_thumb.jpg', // made from the locked cover.png
];
/** Must stay open to everyone. */
const OPEN = [
  'open.webm',
  'open.mp4', // a copy of an unlocked file
  'talk.txt', // an ORIGINAL that merely shares the base name: never locked by the name rule
  'lk.thumbs/open_000001.jpg',
];

async function put(
  filename: string,
  source: 'original' | 'derivative',
  derivedFromId?: string,
): Promise<string> {
  const rev = await repo.putFileRevision({
    identifier: 'lk',
    filename,
    source,
    sha256: sealed.sha256,
    md5: sealed.md5,
    sha1: sealed.sha1,
    size: BigInt(sealed.size),
    ...(derivedFromId !== undefined ? { derivedFromId } : {}),
  });
  return rev.id!;
}

async function seed(
  metadata: Record<string, string[]> = { 'locked-file': ['talk.webm', 'cover.png'] },
  createdById: string | null = 'user-A',
): Promise<void> {
  await repo.ensureItem({
    identifier: 'lk',
    mediatype: 'movies',
    visibility: 'public',
    ...(createdById ? { createdById } : {}),
    metadata: { title: ['Locks'], ...metadata },
    createIfAbsent: true,
  });
  const talk = await put('talk.webm', 'original');
  await put('talk.mp4', 'derivative', talk);
  await put('web-copy.mp4', 'derivative', talk);
  await put('talk.ia.mp4', 'derivative');
  await put('talk.ogv', 'derivative');
  await put('talk_thumb.jpg', 'derivative');
  await put('lk.thumbs/talk_000001.jpg', 'derivative');
  const cover = await put('cover.png', 'original');
  await put('__ia_thumb.jpg', 'derivative', cover);
  const open = await put('open.webm', 'original');
  await put('open.mp4', 'derivative', open);
  await put('talk.txt', 'original');
  await put('lk.thumbs/open_000001.jpg', 'derivative');
}

const hdr = (auth?: string): Record<string, string> => (auth ? { authorization: auth } : {});
const urlPath = (file: string): string => file.split('/').map(encodeURIComponent).join('/');
const dl = (file: string, auth?: string, token?: string) =>
  app.inject({
    method: 'GET',
    url: `/download/lk/${urlPath(file)}${token ? `?token=${encodeURIComponent(token)}` : ''}`,
    headers: hdr(auth),
  });
const s3 = (file: string, auth?: string, token?: string) =>
  app.inject({
    method: 'GET',
    url: `/lk/${urlPath(file)}${token ? `?token=${encodeURIComponent(token)}` : ''}`,
    headers: hdr(auth),
  });

beforeEach(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-locked-derivatives-'));
  roots.push(dir);
  const blobStore = new LocalFsBlobStore(dir);
  repo = new InMemoryItemRepository();
  const verifier = new InMemoryKeypairVerifier();
  verifier.addKey('AK_A', 'SK_A', { userId: 'user-A', role: 'uploader', scopes: ['upload'] });
  verifier.addKey('AK_B', 'SK_B', { userId: 'user-B', role: 'uploader', scopes: ['upload'] });
  verifier.addKey('AK_ADMIN', 'SK_ADMIN', { userId: 'user-admin', role: 'admin', scopes: ['upload'] });
  verifier.addKey('AK_MOD', 'SK_MOD', { userId: 'user-mod', role: 'moderator', scopes: ['upload'] });
  sealed = await blobStore.put(Readable.from(payload));
  app = buildServer(loadConfig(baseEnv), { repo, blobStore, keypairVerifier: verifier });
});

afterAll(async () => {
  await Promise.all(roots.map((r) => fs.rm(r, { recursive: true, force: true })));
});

describe('a per-file lock covers the files made from the locked file', () => {
  it('GET /download: copies, stills and the thumbnail of a locked file are refused to a visitor', async () => {
    await seed();
    for (const file of CLOSED) {
      for (const auth of [undefined, AUTH_B]) {
        const res = await dl(file, auth);
        expect([file, res.statusCode]).toEqual([file, 403]);
        expect(res.rawPayload.equals(payload)).toBe(false);
      }
    }
    expect(
      (await app.inject({ method: 'HEAD', url: '/download/lk/talk.mp4' })).statusCode,
    ).toBe(403);
  });

  it('S3-style GET: the same files are refused to a visitor', async () => {
    await seed();
    for (const file of CLOSED) {
      for (const auth of [undefined, AUTH_B]) {
        const res = await s3(file, auth);
        expect([file, res.statusCode]).toEqual([file, 403]);
        expect(res.rawPayload.equals(payload)).toBe(false);
      }
    }
  });

  it('files that were not made from a locked file stay open, on both surfaces', async () => {
    await seed();
    for (const file of OPEN) {
      expect([file, (await dl(file)).statusCode]).toEqual([file, 200]);
      expect([file, (await s3(file)).statusCode]).toEqual([file, 200]);
    }
  });

  it('with nothing locked, every copy is open', async () => {
    await seed({});
    for (const file of [...CLOSED, ...OPEN]) {
      expect([file, (await dl(file)).statusCode]).toEqual([file, 200]);
    }
  });

  it('the owner and staff still read every copy with their own key', async () => {
    await seed();
    for (const auth of [AUTH_A, AUTH_ADMIN, AUTH_MOD]) {
      for (const file of CLOSED) {
        expect([file, (await dl(file, auth)).statusCode]).toEqual([file, 200]);
        expect([file, (await s3(file, auth)).statusCode]).toEqual([file, 200]);
      }
    }
  });

  it('an owner link for exactly that copy opens it; an ordinary sign-in link or a link for another file does not', async () => {
    await seed({ 'locked-file': ['talk.webm', 'cover.png'], 'access-restricted-item': ['true'] });
    const exp = Math.floor(Date.now() / 1000) + 3600;
    for (const file of ['talk.mp4', 'talk.ia.mp4', 'lk.thumbs/talk_000001.jpg', '__ia_thumb.jpg']) {
      const good = signLockedFileToken({ identifier: 'lk', filename: file, exp }, SECRET);
      expect([file, (await dl(file, undefined, good)).statusCode]).toEqual([file, 200]);
      expect([file, (await s3(file, undefined, good)).statusCode]).toEqual([file, 200]);
      // What every signed-in viewer of a sign-in-only item holds:
      const ordinary = signDownloadToken({ identifier: 'lk', filename: file, exp }, SECRET);
      expect([file, (await dl(file, undefined, ordinary)).statusCode]).toEqual([file, 403]);
      expect([file, (await s3(file, undefined, ordinary)).statusCode]).toEqual([file, 403]);
    }
    // The owner's link to the original does not open its copy (each link is for one file).
    const forOriginal = signLockedFileToken({ identifier: 'lk', filename: 'talk.webm', exp }, SECRET);
    expect((await dl('talk.mp4', undefined, forOriginal)).statusCode).toBe(403);
  });

  it('an item without a recorded owner: the copies open for staff only', async () => {
    await seed(undefined, null);
    expect((await dl('talk.mp4', AUTH_A)).statusCode).toBe(403);
    expect((await dl('talk.mp4', AUTH_ADMIN)).statusCode).toBe(200);
  });

  it('a copy stays closed when its original is replaced by a new upload (lineage to an older revision)', async () => {
    await seed();
    await put('talk.webm', 'original'); // revision 2: talk.mp4 still points at revision 1
    expect((await dl('talk.mp4')).statusCode).toBe(403);
    expect((await dl('web-copy.mp4')).statusCode).toBe(403);
  });

  it('a copy whose lineage points at an UNLOCKED file is not closed by a similar name', async () => {
    await seed({ 'locked-file': ['open.txt'] });
    // By name alone open.mp4 would look made from open.txt; its recorded parent says otherwise.
    // open.mp4 was made from open.webm (lineage), which is not locked.
    expect((await dl('open.mp4')).statusCode).toBe(200);
  });

  it('the ZIP of the whole item never carries a locked file or anything made from one', async () => {
    await seed();
    const res = await app.inject({ method: 'GET', url: '/compress/lk' });
    expect(res.statusCode).toBe(200);
    const names = zipNames(res.rawPayload);
    for (const file of CLOSED) expect(names).not.toContain(file);
    expect(names).toContain('open.webm');
    expect(names).toContain('talk.txt');
  });

  it('the thumbnail redirect never points at a thumbnail made from a locked picture', async () => {
    await seed();
    const res = await app.inject({ method: 'GET', url: '/services/img/lk' });
    expect(res.statusCode).toBe(302);
    // Falls back to the first picture anyone may fetch, and that address really serves.
    expect(res.headers['location']).toBe(
      'https://dl.example.com/download/lk/lk.thumbs/open_000001.jpg',
    );
    expect((await dl('lk.thumbs/open_000001.jpg')).statusCode).toBe(200);
  });

  it('the thumbnail redirect is a 404 when every picture is closed', async () => {
    await seed();
    await repo.deleteFile('lk', 'lk.thumbs/open_000001.jpg', false);
    const res = await app.inject({ method: 'GET', url: '/services/img/lk' });
    expect(res.statusCode).toBe(404);
  });

  it('an unlocked item keeps its made thumbnail', async () => {
    await seed({});
    const res = await app.inject({ method: 'GET', url: '/services/img/lk' });
    expect(res.headers['location']).toBe('https://dl.example.com/download/lk/__ia_thumb.jpg');
  });

  it('/metadata names the file each copy was made from', async () => {
    await seed();
    const res = await app.inject({ method: 'GET', url: '/metadata/lk' });
    const files = (res.json() as { files: { name: string; original?: string }[] }).files;
    const original = (name: string) => files.find((f) => f.name === name)?.original;
    expect(original('talk.mp4')).toBe('talk.webm');
    expect(original('__ia_thumb.jpg')).toBe('cover.png');
    expect(original('talk.ia.mp4')).toBeUndefined();
    expect(original('talk.webm')).toBeUndefined();
  });
});

/** File names in a ZIP, read from its central directory (enough for a stored, non-zip64 archive). */
function zipNames(zip: Buffer): string[] {
  const names: string[] = [];
  let at = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  while (at >= 0 && at + 46 <= zip.length && zip.readUInt32LE(at) === 0x02014b50) {
    const nameLen = zip.readUInt16LE(at + 28);
    const extraLen = zip.readUInt16LE(at + 30);
    const commentLen = zip.readUInt16LE(at + 32);
    names.push(zip.subarray(at + 46, at + 46 + nameLen).toString('utf8'));
    at += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}
