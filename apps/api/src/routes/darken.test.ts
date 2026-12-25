import { Readable } from 'node:stream';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';

/**
 * Moderation DARKEN enforcement (HTTP 451, slice g; CONTRACT §6 `items.takedown`, D27). When an
 * item is darkened (`items.item.darkenedAt` set), EVERY ITEMS read path returns
 * `451 Unavailable For Legal Reasons` — not 404 (the item exists) and not 403 (it is legally
 * unavailable) — and the item drops out of search. Darken is PER-ITEM: darkening item A must NOT
 * darken item B even when B shares an identical payload/blob (D27 no-propagation).
 *
 * In-memory double, no DB: `repo.setDarkenedAt` stands in for the web moderation uphold/revert the
 * `lib/moderation` layer performs via Prisma. The SQL exclusion + the uphold/reject/revert state
 * transitions are proven at the DB level (apps/api prisma.db.test.ts, apps/web moderation.db.test).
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
  // Enable the ZIP endpoint so /compress is reachable (otherwise it is an unconditional 404).
  IA_ENABLE_ZIP_DOWNLOAD: 'true',
};

const roots: string[] = [];
// ONE payload, sealed ONCE → ONE content address shared by BOTH items (identical blob = the D27 case).
const payload = Buffer.from('shared bytes — one blob, referenced by two items');

// A LOW credential whose owning key is role=admin, so `keypairCanMutateItem` always passes and the
// write handlers reach the darken WRITE-FREEZE check rather than an ownership 403 (slice g #6 tests).
const ADMIN_ACCESS = 'adminkey';
const ADMIN_SECRET = 'adminsecret';
const ADMIN_AUTH = `LOW ${ADMIN_ACCESS}:${ADMIN_SECRET}`;

interface Sealed {
  sha256: string;
  md5: string;
  sha1: string;
  size: number;
}

/** Build a server with two PUBLIC items whose single file points at the SAME sealed blob. */
async function makeServer(): Promise<{
  app: FastifyInstance;
  repo: InMemoryItemRepository;
  blobStore: LocalFsBlobStore;
  sealed: Sealed;
}> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-darken-'));
  roots.push(dir);
  const blobStore = new LocalFsBlobStore(dir);
  const repo = new InMemoryItemRepository();
  const sealed = await blobStore.put(Readable.from(payload));
  for (const identifier of ['target', 'sibling']) {
    await repo.ensureItem({ identifier, mediatype: 'data', visibility: 'public', createIfAbsent: true });
    await repo.putFileRevision({
      identifier,
      filename: 'file.bin',
      sha256: sealed.sha256, // SAME content address for both items → identical payload (D27)
      md5: sealed.md5,
      sha1: sealed.sha1,
      size: BigInt(sealed.size),
    });
  }
  const verifier = new InMemoryKeypairVerifier();
  verifier.addKey(ADMIN_ACCESS, ADMIN_SECRET, { scopes: ['upload'], role: 'admin' });
  const app = buildServer(loadConfig(baseEnv), { blobStore, repo, keypairVerifier: verifier });
  return { app, repo, blobStore, sealed };
}

async function searchIdentifiers(app: FastifyInstance): Promise<string[]> {
  const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*:*&rows=100' });
  const body = res.json() as { response: { docs: { identifier: string }[] } };
  return body.response.docs.map((d) => d.identifier);
}

afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

describe('darken — 451 on every read path (live/darkened/reverted)', () => {
  let app: FastifyInstance;
  let repo: InMemoryItemRepository;

  beforeEach(async () => {
    ({ app, repo } = await makeServer());
  });

  it('serves 200 while the item is LIVE (no darken marker)', async () => {
    expect((await app.inject({ method: 'GET', url: '/download/target/file.bin' })).statusCode).toBe(200);
    const meta = await app.inject({ method: 'GET', url: '/metadata/target' });
    expect(meta.statusCode).toBe(200);
    expect((meta.json() as { metadata?: unknown }).metadata).toBeTruthy();
    expect((await app.inject({ method: 'GET', url: '/compress/target' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/target/file.bin' })).statusCode).toBe(200);
    await app.close();
  });

  it('returns 451 on download / metadata / compress / ias3 GET once DARKENED', async () => {
    expect(repo.setDarkenedAt('target', new Date())).toBe(true);

    const dl = await app.inject({ method: 'GET', url: '/download/target/file.bin' });
    expect(dl.statusCode).toBe(451);
    expect((dl.json() as { reason?: string }).reason).toBe('removed_for_legal_reasons');

    const meta = await app.inject({ method: 'GET', url: '/metadata/target' });
    expect(meta.statusCode).toBe(451);
    const metaBody = meta.json() as { reason?: string; metadata?: unknown; files?: unknown };
    expect(metaBody.reason).toBe('removed_for_legal_reasons');
    // Must NOT leak the item's metadata/files on the tombstone.
    expect(metaBody.metadata).toBeUndefined();
    expect(metaBody.files).toBeUndefined();

    expect((await app.inject({ method: 'GET', url: '/compress/target' })).statusCode).toBe(451);

    const ias3 = await app.inject({ method: 'GET', url: '/target/file.bin' });
    expect(ias3.statusCode).toBe(451);
    expect(ias3.headers['content-type']).toContain('xml');
    expect(ias3.body).toContain('UnavailableForLegalReasons');
    await app.close();
  });

  it('a darkened item is excluded from /advancedsearch.php', async () => {
    expect(await searchIdentifiers(app)).toEqual(expect.arrayContaining(['target', 'sibling']));
    repo.setDarkenedAt('target', new Date());
    const ids = await searchIdentifiers(app);
    expect(ids).not.toContain('target');
    expect(ids).toContain('sibling');
    await app.close();
  });

  it('REVERT (clear darkenedAt) restores 200 on every read path', async () => {
    repo.setDarkenedAt('target', new Date());
    expect((await app.inject({ method: 'GET', url: '/download/target/file.bin' })).statusCode).toBe(451);

    expect(repo.setDarkenedAt('target', null)).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/download/target/file.bin' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/metadata/target' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/compress/target' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/target/file.bin' })).statusCode).toBe(200);
    expect(await searchIdentifiers(app)).toContain('target');
    await app.close();
  });
});

describe('darken — PRIVATE darkened behaves as private, never 451 (#4, no existence leak)', () => {
  // A PRIVATE darkened item must NOT return 451 to an anonymous caller — a 451 on a private identifier
  // would leak that it exists. It falls through to the normal private response (404 / empty / 403),
  // byte-for-byte indistinguishable from an ordinary private item. Only PUBLIC/UNLISTED darkened items
  // get the public 451 tombstone. (The authed-private-caller-451 lands with slice e's private-read authz.)
  async function withPrivateDarkened(): Promise<FastifyInstance> {
    const { app, repo, blobStore } = await makeServer();
    const sealed = await blobStore.put(Readable.from(Buffer.from('private darkened bytes')));
    await repo.ensureItem({ identifier: 'priv', mediatype: 'data', visibility: 'private', createIfAbsent: true });
    await repo.putFileRevision({
      identifier: 'priv',
      filename: 'file.bin',
      sha256: sealed.sha256,
      md5: sealed.md5,
      sha1: sealed.sha1,
      size: BigInt(sealed.size),
    });
    expect(repo.setDarkenedAt('priv', new Date())).toBe(true);
    return app;
  }

  it('anonymous /download of a private darkened item → 404 (not 451)', async () => {
    const app = await withPrivateDarkened();
    expect((await app.inject({ method: 'GET', url: '/download/priv/file.bin' })).statusCode).toBe(404);
    await app.close();
  });

  it('anonymous /metadata of a private darkened item → 200 empty {} (not 451)', async () => {
    const app = await withPrivateDarkened();
    const res = await app.inject({ method: 'GET', url: '/metadata/priv' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({});
    await app.close();
  });

  it('anonymous /compress of a private darkened item → 404 (not 451)', async () => {
    const app = await withPrivateDarkened();
    expect((await app.inject({ method: 'GET', url: '/compress/priv' })).statusCode).toBe(404);
    await app.close();
  });

  it('anonymous ias3 GET of a private darkened item → 404 NoSuchBucket (not 451, not 403)', async () => {
    // Indistinguishable from an absent identifier (slice e): a 403-vs-404 split would leak
    // that the private item exists; 451 would leak it too. So the anonymous read is a plain 404.
    const app = await withPrivateDarkened();
    const res = await app.inject({ method: 'GET', url: '/priv/file.bin' });
    expect(res.statusCode).toBe(404);
    expect(res.body).toContain('NoSuchBucket');
    await app.close();
  });
});

describe('darken — WRITE FREEZE (#6): mutating a darkened item → 451, revert clears it', () => {
  // A darkened item's writes are frozen: an authorized writer (admin here, so ownership always passes
  // and we reach the freeze, not a 403) gets 451 on file PUT/DELETE, bucket make, and POST /metadata.
  // A REVERT (clearing darkenedAt) must restore the ability to write. Enforced inside the repo mutation
  // under the item-row lock; here the in-memory repo throws ItemDarkenedError, mapped to 451 by the route.
  it('file PUT, bucket make, DELETE and POST /metadata all 451 while darkened; writable again after revert', async () => {
    const { app, repo } = await makeServer();
    repo.setDarkenedAt('target', new Date());

    const put = await app.inject({
      method: 'PUT',
      url: '/target/new.bin',
      headers: { authorization: ADMIN_AUTH, 'content-type': 'application/octet-stream' },
      payload: 'new bytes',
    });
    expect(put.statusCode).toBe(451);
    expect(put.body).toContain('UnavailableForLegalReasons');

    const bucket = await app.inject({
      method: 'PUT',
      url: '/target',
      headers: { authorization: ADMIN_AUTH, 'x-archive-meta00-title': 'uri(Changed)' },
    });
    expect(bucket.statusCode).toBe(451);

    const del = await app.inject({
      method: 'DELETE',
      url: '/target/file.bin',
      headers: { authorization: ADMIN_AUTH },
    });
    expect(del.statusCode).toBe(451);
    expect(del.body).toContain('UnavailableForLegalReasons');

    const p = new URLSearchParams();
    p.set('-patch', JSON.stringify([{ op: 'add', path: '/note', value: 'x' }]));
    p.set('-target', 'metadata');
    const meta = await app.inject({
      method: 'POST',
      url: '/metadata/target',
      headers: { authorization: ADMIN_AUTH, 'content-type': 'application/x-www-form-urlencoded' },
      payload: p.toString(),
    });
    expect(meta.statusCode).toBe(451);

    // REVERT: clearing the marker re-enables writes (the file PUT that 451'd now succeeds).
    expect(repo.setDarkenedAt('target', null)).toBe(true);
    const putAgain = await app.inject({
      method: 'PUT',
      url: '/target/new.bin',
      headers: { authorization: ADMIN_AUTH, 'content-type': 'application/octet-stream' },
      payload: 'new bytes',
    });
    expect(putAgain.statusCode).toBe(200);
    await app.close();
  });
});

describe('darken — collection-stats on a darkened collection root → zero (#5)', () => {
  it('a darkened collection root reports the all-zero aggregate, like an unknown id', async () => {
    const { app, repo, blobStore } = await makeServer();
    const sealed = await blobStore.put(Readable.from(Buffer.from('collection member bytes')));
    await repo.ensureItem({ identifier: 'coll', mediatype: 'collection', visibility: 'public', createIfAbsent: true });
    await repo.ensureItem({
      identifier: 'mem',
      mediatype: 'data',
      visibility: 'public',
      metadata: { collection: ['coll'] },
      createIfAbsent: true,
    });
    await repo.putFileRevision({
      identifier: 'mem',
      filename: 'file.bin',
      sha256: sealed.sha256,
      md5: sealed.md5,
      sha1: sealed.sha1,
      size: BigInt(sealed.size),
    });

    const live = await app.inject({ method: 'GET', url: '/services/collection-stats/coll' });
    expect(live.json()).toEqual({ item_count: 1, file_count: 1, storage_size: String(sealed.size) });

    // Darken the ROOT collection → the traversal must seed nothing ⇒ all zeros (no subtree stats leak).
    repo.setDarkenedAt('coll', new Date());
    const dark = await app.inject({ method: 'GET', url: '/services/collection-stats/coll' });
    expect(dark.json()).toEqual({ item_count: 0, file_count: 0, storage_size: '0' });

    // Reverting restores the aggregate.
    repo.setDarkenedAt('coll', null);
    expect((await app.inject({ method: 'GET', url: '/services/collection-stats/coll' })).json()).toEqual({
      item_count: 1,
      file_count: 1,
      storage_size: String(sealed.size),
    });
    await app.close();
  });
});

describe('darken — D27 per-item (no propagation to an identical payload)', () => {
  it('darkening `target` does NOT darken `sibling`, which shares the same blob', async () => {
    const { app, repo } = await makeServer();
    repo.setDarkenedAt('target', new Date());

    // target → 451 everywhere.
    expect((await app.inject({ method: 'GET', url: '/download/target/file.bin' })).statusCode).toBe(451);
    expect((await app.inject({ method: 'GET', url: '/metadata/target' })).statusCode).toBe(451);
    expect((await app.inject({ method: 'GET', url: '/target/file.bin' })).statusCode).toBe(451);

    // sibling — SAME payload/blob — is untouched: still 200 everywhere and still in search.
    const sibDl = await app.inject({ method: 'GET', url: '/download/sibling/file.bin' });
    expect(sibDl.statusCode).toBe(200);
    expect(sibDl.rawPayload.equals(payload)).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/metadata/sibling' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/sibling/file.bin' })).statusCode).toBe(200);
    expect(await searchIdentifiers(app)).toContain('sibling');
    await app.close();
  });
});
