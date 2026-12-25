import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';
import {
  COMMUNITY_COLLECTIONS,
  communityCollectionFor,
  ensureDefaultCollections,
  refusedCollections,
  withDefaultCollection,
} from '../native/collections.js';

/**
 * Collections: the community collections every archive has, where an upload goes when it names no
 * collection, and who may put an item into whose collection.
 */
const testEnv = {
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

const ALICE = 'LOW ALICE:alice-secret';
const BOB = 'LOW BOB:bob-secret';
const STAFF = 'LOW STAFF:staff-secret';

const roots: string[] = [];
let app: FastifyInstance;
let repo: InMemoryItemRepository;

beforeEach(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-collections-test-'));
  roots.push(dir);
  repo = new InMemoryItemRepository();
  const verifier = new InMemoryKeypairVerifier();
  verifier.addKey('ALICE', 'alice-secret', { userId: 'alice' });
  verifier.addKey('BOB', 'bob-secret', { userId: 'bob' });
  verifier.addKey('STAFF', 'staff-secret', { userId: 'staff', role: 'admin' });
  app = buildServer(loadConfig(testEnv), {
    blobStore: new LocalFsBlobStore(dir),
    repo,
    keypairVerifier: verifier,
  });
});

afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

const makeItem = (auth: string, identifier: string, meta: Record<string, string> = {}) =>
  app.inject({
    method: 'PUT',
    url: `/${identifier}`,
    headers: { authorization: auth, 'x-archive-auto-make-bucket': '1', ...meta },
  });

const collectionsOf = async (identifier: string) =>
  (await repo.getItem(identifier))?.metadata['collection'];

const editCollections = (auth: string, identifier: string, value: string | string[]) => {
  const form = new URLSearchParams();
  form.set('-target', 'metadata');
  form.set('-patch', JSON.stringify([{ op: 'add', path: '/collection', value }]));
  return app.inject({
    method: 'POST',
    url: `/metadata/${identifier}`,
    headers: { authorization: auth, 'content-type': 'application/x-www-form-urlencoded' },
    payload: form.toString(),
  });
};

describe('default collections', () => {
  it('creates one community collection per kind, owned by nobody', async () => {
    const created = await ensureDefaultCollections(repo);
    expect(created).toEqual(COMMUNITY_COLLECTIONS.map((c) => c.identifier));
    for (const c of COMMUNITY_COLLECTIONS) {
      const item = await repo.getItem(c.identifier);
      expect(item?.mediatype).toBe('collection');
      expect(item?.visibility).toBe('public');
      expect(item?.createdById ?? null).toBeNull();
      expect(item?.metadata['title']).toEqual([c.title]);
    }
    expect((await repo.getItem('opensource_movies'))?.metadata['title']).toEqual(['Community Video']);
  });

  it('is repeatable and never overwrites a collection that was edited', async () => {
    await ensureDefaultCollections(repo);
    await repo.ensureItem({
      identifier: 'opensource',
      metadata: { title: ['Our Library'], description: [] },
      createIfAbsent: false,
    });
    expect(await ensureDefaultCollections(repo)).toEqual([]);
    const item = await repo.getItem('opensource');
    expect(item?.metadata['title']).toEqual(['Our Library']);
    expect(item?.metadata['description']).toBeUndefined();
  });

  it('leaves an identifier that is already taken by something else alone', async () => {
    await repo.ensureItem({
      identifier: 'opensource_audio',
      mediatype: 'audio',
      createdById: 'alice',
      metadata: { title: ['My tape'] },
      createIfAbsent: true,
    });
    const created = await ensureDefaultCollections(repo);
    expect(created).not.toContain('opensource_audio');
    const item = await repo.getItem('opensource_audio');
    expect(item?.mediatype).toBe('audio');
    expect(item?.createdById).toBe('alice');
  });

  it('maps every kind of item to a community collection', () => {
    expect(communityCollectionFor('texts')).toBe('opensource');
    expect(communityCollectionFor('audio')).toBe('opensource_audio');
    expect(communityCollectionFor('movies')).toBe('opensource_movies');
    expect(communityCollectionFor('image')).toBe('opensource_image');
    expect(communityCollectionFor('software')).toBe('open_source_software');
    expect(communityCollectionFor('data')).toBe('opensource_media');
    expect(communityCollectionFor('web')).toBe('opensource_media');
    expect(communityCollectionFor(undefined)).toBe('opensource_media');
    const ids = new Set(COMMUNITY_COLLECTIONS.map((c) => c.identifier));
    for (const mt of ['texts', 'audio', 'movies', 'image', 'software', 'data', 'web']) {
      expect(ids.has(communityCollectionFor(mt))).toBe(true);
    }
  });

  it('never files a new collection under a community collection', () => {
    expect(withDefaultCollection({ mediatype: ['collection'], title: ['Mine'] })).toEqual({
      mediatype: ['collection'],
      title: ['Mine'],
    });
  });
});

describe('an upload that names no collection', () => {
  // As on a running archive: the community collections exist from start-up.
  beforeEach(async () => {
    await ensureDefaultCollections(repo);
  });
  it('goes into the community collection for its kind (create the item first)', async () => {
    const res = await makeItem(ALICE, 'alice-film', { 'x-archive-meta00-mediatype': 'movies' });
    expect(res.statusCode).toBe(200);
    expect(await collectionsOf('alice-film')).toEqual(['opensource_movies']);
  });

  it('goes into the community collection for its kind (file sent straight away)', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/alice-book/book.txt',
      headers: {
        authorization: ALICE,
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
        'x-archive-meta00-mediatype': 'texts',
      },
      payload: 'hello',
    });
    expect(res.statusCode).toBe(200);
    expect(await collectionsOf('alice-book')).toEqual(['opensource']);
  });

  it('with no kind either, goes into the general community collection', async () => {
    expect((await makeItem(ALICE, 'alice-misc')).statusCode).toBe(200);
    expect(await collectionsOf('alice-misc')).toEqual(['opensource_media']);
  });

  it('a later file added to the same item changes nothing', async () => {
    await makeItem(ALICE, 'alice-film', { 'x-archive-meta00-mediatype': 'movies' });
    const form = new URLSearchParams();
    form.set('-target', 'metadata');
    form.set('-patch', JSON.stringify([{ op: 'remove', path: '/collection' }]));
    const cleared = await app.inject({
      method: 'POST',
      url: '/metadata/alice-film',
      headers: { authorization: ALICE, 'content-type': 'application/x-www-form-urlencoded' },
      payload: form.toString(),
    });
    expect(cleared.statusCode).toBe(200);
    const res = await app.inject({
      method: 'PUT',
      url: '/alice-film/clip.mp4',
      headers: { authorization: ALICE, 'content-type': 'application/octet-stream' },
      payload: 'bytes',
    });
    expect(res.statusCode).toBe(200);
    // The owner took it out of every collection; adding a file does not put it back.
    expect(await collectionsOf('alice-film')).toBeUndefined();
  });

  it('a new collection is not filed under a community collection', async () => {
    const res = await makeItem(ALICE, 'alice-shelf', {
      'x-archive-meta00-mediatype': 'collection',
      'x-archive-meta00-title': 'Shelf',
    });
    expect(res.statusCode).toBe(200);
    expect((await repo.getItem('alice-shelf'))?.mediatype).toBe('collection');
    expect(await collectionsOf('alice-shelf')).toBeUndefined();
  });
});

describe('an upload that names collections', () => {
  // As on a running archive: the community collections exist from start-up.
  beforeEach(async () => {
    await ensureDefaultCollections(repo);
  });
  beforeEach(async () => {
    await makeItem(ALICE, 'alice-shelf', { 'x-archive-meta00-mediatype': 'collection' });
  });

  it('keeps them: own collection plus a community collection', async () => {
    const res = await makeItem(ALICE, 'alice-film', {
      'x-archive-meta00-mediatype': 'movies',
      'x-archive-meta00-collection': 'alice-shelf',
      'x-archive-meta01-collection': 'opensource_audio',
    });
    expect(res.statusCode).toBe(200);
    expect(await collectionsOf('alice-film')).toEqual(['alice-shelf', 'opensource_audio']);
  });

  it("refuses someone else's collection and stores nothing", async () => {
    const res = await makeItem(BOB, 'bob-film', {
      'x-archive-meta00-mediatype': 'movies',
      'x-archive-meta00-collection': 'alice-shelf',
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('<Code>AccessDenied</Code>');
    expect(res.body).toContain('collections you created');
    expect(await repo.getItem('bob-film')).toBeNull();
  });

  it('refuses a collection that does not exist, with the same answer', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/bob-film/a.mp4',
      headers: {
        authorization: BOB,
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
        'x-archive-meta00-collection': 'no-such-shelf',
      },
      payload: 'bytes',
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('collections you created');
    expect(await repo.getItem('bob-film')).toBeNull();
  });

  it('refuses an item of the member that is not a collection', async () => {
    await makeItem(BOB, 'bob-film', { 'x-archive-meta00-mediatype': 'movies' });
    const res = await makeItem(BOB, 'bob-other', { 'x-archive-meta00-collection': 'bob-film' });
    expect(res.statusCode).toBe(403);
  });

  it("lets staff add to anyone's collection", async () => {
    const res = await makeItem(STAFF, 'staff-film', {
      'x-archive-meta00-collection': 'alice-shelf',
    });
    expect(res.statusCode).toBe(200);
    expect(await collectionsOf('staff-film')).toEqual(['alice-shelf']);
  });
});

describe('editing the collections of an item', () => {
  // As on a running archive: the community collections exist from start-up.
  beforeEach(async () => {
    await ensureDefaultCollections(repo);
  });
  beforeEach(async () => {
    await makeItem(ALICE, 'alice-shelf', { 'x-archive-meta00-mediatype': 'collection' });
    await makeItem(BOB, 'bob-film', { 'x-archive-meta00-mediatype': 'movies' });
    await makeItem(ALICE, 'alice-film', { 'x-archive-meta00-mediatype': 'movies' });
  });

  it('a member adds their own item to their own collection', async () => {
    const res = await editCollections(ALICE, 'alice-film', ['opensource_movies', 'alice-shelf']);
    expect(res.statusCode).toBe(200);
    expect(await collectionsOf('alice-film')).toEqual(['opensource_movies', 'alice-shelf']);
  });

  it("a member cannot add their item to someone else's collection", async () => {
    const res = await editCollections(BOB, 'bob-film', ['opensource_movies', 'alice-shelf']);
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toContain('collections you created');
    expect(await collectionsOf('bob-film')).toEqual(['opensource_movies']);
  });

  it('collections an item already names are kept when other fields change', async () => {
    // As an import leaves it: collections from elsewhere that nobody here owns.
    await repo.ensureItem({
      identifier: 'bob-film',
      metadata: { collection: ['prelinger', 'opensource_movies'] },
      createIfAbsent: false,
    });
    const res = await editCollections(BOB, 'bob-film', ['prelinger', 'opensource_audio']);
    expect(res.statusCode).toBe(200);
    expect(await collectionsOf('bob-film')).toEqual(['prelinger', 'opensource_audio']);
  });

  it('staff may put any item into any collection', async () => {
    const res = await editCollections(STAFF, 'bob-film', 'alice-shelf');
    expect(res.statusCode).toBe(200);
    expect(await collectionsOf('bob-film')).toEqual(['alice-shelf']);
  });
});

describe('a community name that was taken before the community collections existed', () => {
  it('is not open to everyone, and uploads are not filed into it', async () => {
    await repo.ensureItem({ identifier: 'opensource_movies', mediatype: 'movies', createdById: 'bob', createIfAbsent: true });
    await ensureDefaultCollections(repo);
    expect(await refusedCollections(repo, { userId: 'alice', role: 'uploader' }, ['opensource_movies', 'opensource'])).toEqual(['opensource_movies']);
  });
});
