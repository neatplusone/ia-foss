import { Readable } from 'node:stream';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadConfig, storageKeys } from '@ia-foss/core';
import { PrismaClient } from '@ia-foss/db';
import { buildServer } from '../server.js';
import { PrismaItemRepository } from './prisma.js';
import { createTempBlobStore } from '../storage/blobStore.js';
import type { PutRevisionInput } from './types.js';

/**
 * DB-backed suite for the engagement-stats + profile features (CONTRACT §6, D-stats):
 *   - /metadata uploader {name,username} (createdBy join) + per-file downloads.
 *   - search uploader:<id> filter (createdById).
 *   - incrementViewCount / recordDownload persist + the download_event row (DB-verified).
 *   - GET /services/collection-stats aggregate over members.
 *
 * Gated on `ITEMS_TEST_DATABASE_URL` exactly like `db.test.ts`/`prisma.db.test.ts`: unset ⇒ skip.
 */

const TEST_DB_URL = process.env.ITEMS_TEST_DATABASE_URL;

if (TEST_DB_URL) {
  const name = new URL(TEST_DB_URL).pathname.replace(/^\//, '').replace(/\?.*$/, '');
  if (!name.endsWith('_test')) {
    throw new Error(
      `Refusing to run destructive DB tests against "${name}": the database name must end in _test.`,
    );
  }
}

const describeDb = TEST_DB_URL ? describe : describe.skip;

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

async function waitFor(pred: () => Promise<boolean>, timeoutMs = 2000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
}

const rev = (identifier: string, filename: string, size: number): PutRevisionInput => ({
  identifier,
  filename,
  sha256: `sha256-${identifier}-${filename}`,
  md5: `md5-${identifier}-${filename}`,
  sha1: `sha1-${identifier}-${filename}`,
  size: BigInt(size),
});

describeDb('engagement stats + profile features (CONTRACT §6)', () => {
  let prisma: PrismaClient;
  let repo: PrismaItemRepository;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await prisma.$connect();
    repo = new PrismaItemRepository(prisma);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE auth."user", items.item, items.item_file, items.file_revision, items.metadata_field, ' +
        'items.derive_task, items.takedown, items.quota, items.audit_log, items.favorite, ' +
        'items.download_event RESTART IDENTITY CASCADE;',
    );
  });

  function serverWithDb(env: Record<string, string> = testEnv): FastifyInstance {
    return buildServer(loadConfig(env), { repo });
  }

  describe('GET /metadata — uploader + per-file downloads', () => {
    it('resolves uploader {name,username} from createdBy and surfaces engagement counts', async () => {
      const user = await prisma.user.create({
        data: { name: 'Ada Lovelace', email: 'ada@example.org', username: 'ada' },
      });
      await repo.ensureItem({
        identifier: 'eng-db',
        mediatype: 'texts',
        visibility: 'public',
        createdById: user.id,
        metadata: { title: ['Engagement DB'] },
        createIfAbsent: true,
      });
      await repo.putFileRevision(rev('eng-db', 'doc.txt', 12));
      await repo.incrementViewCount('eng-db');
      await repo.recordDownload('eng-db', 'doc.txt');

      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/metadata/eng-db' });
      const body = res.json();
      expect(body.uploader).toEqual({ name: 'Ada Lovelace', username: 'ada' });
      expect(body.views).toBe(1);
      expect(body.downloads).toBe(1);
      expect(body.files[0]).toMatchObject({ name: 'doc.txt', downloads: 1 });
      await app.close();
    });

    it('uploader is null when the item has no creator', async () => {
      await repo.ensureItem({ identifier: 'orphan-db', mediatype: 'data', visibility: 'public', createIfAbsent: true });
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/metadata/orphan-db' });
      expect(res.json().uploader).toBeNull();
      await app.close();
    });
  });

  describe('incrementViewCount / recordDownload persistence', () => {
    it('incrementViewCount bumps + returns the new count; null for an absent item', async () => {
      await repo.ensureItem({ identifier: 'vc', mediatype: 'data', visibility: 'public', createIfAbsent: true });
      expect(await repo.incrementViewCount('vc')).toBe(1);
      expect(await repo.incrementViewCount('vc')).toBe(2);
      const row = await prisma.item.findUniqueOrThrow({ where: { identifier: 'vc' } });
      expect(row.viewCount).toBe(2);
      expect(await repo.incrementViewCount('ghost')).toBeNull();
    });

    it('recordDownload bumps both counters AND appends a download_event row', async () => {
      await repo.ensureItem({ identifier: 'dc', mediatype: 'data', visibility: 'public', createIfAbsent: true });
      await repo.putFileRevision(rev('dc', 'f.bin', 7));
      await repo.recordDownload('dc', 'f.bin');
      await repo.recordDownload('dc', 'f.bin');

      const item = await prisma.item.findUniqueOrThrow({ where: { identifier: 'dc' } });
      expect(item.downloadCount).toBe(2);
      const file = await prisma.itemFile.findFirstOrThrow({ where: { item: { identifier: 'dc' }, filename: 'f.bin' } });
      expect(file.downloadCount).toBe(2);
      const events = await prisma.downloadEvent.count({ where: { item: { identifier: 'dc' } } });
      expect(events).toBe(2);
    });
  });

  describe('GET /download — fire-and-forget persists to Postgres when enabled', () => {
    it('a 200 serve logs a download_event + bumps counters; a stats error never breaks the serve', async () => {
      const blobStore = createTempBlobStore();
      const payload = Buffer.from('persisted download bytes\n');
      const sealed = await blobStore.put(Readable.from(payload));
      await repo.ensureItem({ identifier: 'dl-db', mediatype: 'data', visibility: 'public', createIfAbsent: true });
      await repo.putFileRevision({
        identifier: 'dl-db',
        filename: 'f.bin',
        sha256: sealed.sha256,
        md5: sealed.md5,
        sha1: sealed.sha1,
        size: BigInt(sealed.size),
      });

      const app = buildServer(loadConfig({ ...testEnv, IA_STATS_DOWNLOADS: 'true' }), { repo, blobStore });
      const res = await app.inject({ method: 'GET', url: '/download/dl-db/f.bin' });
      expect(res.statusCode).toBe(200);

      expect(
        await waitFor(async () => (await prisma.downloadEvent.count({ where: { item: { identifier: 'dl-db' } } })) === 1),
      ).toBe(true);
      const item = await prisma.item.findUniqueOrThrow({ where: { identifier: 'dl-db' } });
      expect(item.downloadCount).toBe(1);
      await app.close();
    });

    it('a stream that errors AFTER get() resolves logs NO download_event and bumps no counter (REINSPECT-02)', async () => {
      const blobStore = createTempBlobStore();
      await repo.ensureItem({ identifier: 'dl-err', mediatype: 'data', visibility: 'public', createIfAbsent: true });
      const fakeSha = 'b'.repeat(64);
      await repo.putFileRevision({ identifier: 'dl-err', filename: 'f.bin', sha256: fakeSha, md5: 'm', sha1: 's', size: 10n });
      // A DIRECTORY where the blob bytes belong: stat()/get() resolve, the read stream errors EISDIR
      // mid-serve — so the serve never completes and accounting must not fire.
      await fs.mkdir(path.join(blobStore.rootDir, storageKeys.blob(fakeSha)), { recursive: true });

      const app = buildServer(loadConfig({ ...testEnv, IA_STATS_DOWNLOADS: 'true' }), { repo, blobStore });
      const res = await app.inject({ method: 'GET', url: '/download/dl-err/f.bin' });
      expect(res.statusCode).not.toBe(206);
      // Give any (erroneous) fire-and-forget a chance to run, then assert the DB saw nothing.
      await new Promise((r) => setTimeout(r, 150));
      const events = await prisma.downloadEvent.count({ where: { item: { identifier: 'dl-err' } } });
      expect(events).toBe(0);
      const item = await prisma.item.findUniqueOrThrow({ where: { identifier: 'dl-err' } });
      expect(item.downloadCount).toBe(0);
      await app.close();
    });
  });

  describe('search uploader:<id> (createdById filter)', () => {
    async function seedUploads(): Promise<{ ada: string; bob: string }> {
      const ada = await prisma.user.create({ data: { name: 'Ada', email: 'ada2@example.org', username: 'ada2' } });
      const bob = await prisma.user.create({ data: { name: 'Bob', email: 'bob@example.org', username: 'bob' } });
      await repo.ensureItem({ identifier: 'ada-a', mediatype: 'texts', visibility: 'public', createdById: ada.id, metadata: { title: ['Ada A'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'ada-b', mediatype: 'image', visibility: 'public', createdById: ada.id, metadata: { title: ['Ada B'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'bob-a', mediatype: 'texts', visibility: 'public', createdById: bob.id, metadata: { title: ['Bob A'] }, createIfAbsent: true });
      return { ada: ada.id, bob: bob.id };
    }

    const idsOf = (res: { json: () => { response: { docs: { identifier: string }[] } } }) =>
      res.json().response.docs.map((d) => d.identifier).sort();

    it('browse path (no text) filters to the uploader', async () => {
      const { ada } = await seedUploads();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=' + encodeURIComponent(`uploader:${ada}`) });
      expect(idsOf(res)).toEqual(['ada-a', 'ada-b']);
      expect(res.json().response.docs[0]).toHaveProperty('views', 0);
      expect(res.json().response.docs[0]).toHaveProperty('favorites', 0);
      await app.close();
    });

    it('full-text path filters to the uploader', async () => {
      const { ada } = await seedUploads();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=' + encodeURIComponent(`uploader:${ada} AND Ada`) });
      expect(idsOf(res)).toEqual(['ada-a', 'ada-b']);
      await app.close();
    });

    it('uploader: combines with mediatype:', async () => {
      const { ada } = await seedUploads();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=' + encodeURIComponent(`uploader:${ada} AND mediatype:image`) });
      expect(idsOf(res)).toEqual(['ada-b']);
      await app.close();
    });
  });

  describe('GET /services/collection-stats', () => {
    async function seedCollection(): Promise<void> {
      await repo.ensureItem({ identifier: 'coll-db', mediatype: 'collection', visibility: 'public', metadata: { title: ['Coll'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'cm1', mediatype: 'texts', visibility: 'public', metadata: { collection: ['coll-db'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'cm2', mediatype: 'image', visibility: 'public', metadata: { collection: ['coll-db', 'other'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'cm-out', mediatype: 'texts', visibility: 'public', metadata: { collection: ['other'] }, createIfAbsent: true });
      await repo.putFileRevision(rev('cm1', 'a.txt', 10));
      await repo.putFileRevision(rev('cm1', 'b.txt', 20));
      await repo.putFileRevision(rev('cm2', 'c.png', 5));
    }

    it('aggregates member item_count/file_count/storage_size', async () => {
      await seedCollection();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/services/collection-stats/coll-db' });
      expect(res.statusCode).toBe(200);
      // storage_size is a decimal STRING (CONTRACT §1, STATS-07).
      expect(res.json()).toEqual({ item_count: 2, file_count: 3, storage_size: '35' });
      await app.close();
    });

    it('an unknown / non-collection id yields zeros', async () => {
      await seedCollection();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/services/collection-stats/no-such' });
      expect(res.json()).toEqual({ item_count: 0, file_count: 0, storage_size: '0' });
      await app.close();
    });

    it('excludes a private member from the aggregate (no byte/file leak)', async () => {
      await seedCollection();
      // A private member of coll-db carrying a large file — it must NOT inflate the public aggregate.
      await repo.ensureItem({ identifier: 'cm-secret', mediatype: 'texts', visibility: 'private', metadata: { collection: ['coll-db'] }, createIfAbsent: true });
      await repo.putFileRevision(rev('cm-secret', 'leak.txt', 9999));
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/services/collection-stats/coll-db' });
      // Unchanged: the private member contributes nothing (still 2 public members / 3 files / 35 bytes).
      expect(res.json()).toEqual({ item_count: 2, file_count: 3, storage_size: '35' });
      await app.close();
    });

    it('aggregates RECURSIVELY over the sub-collection subtree (nested)', async () => {
      // root ─▶ sub (sub-collection) ─▶ nested content item (2 files: 10+20); plus a content item
      // directly under root (1 file: 5). root's totals must include the nested item's bytes/files.
      await repo.ensureItem({ identifier: 'root', mediatype: 'collection', visibility: 'public', metadata: { title: ['Root'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'sub', mediatype: 'collection', visibility: 'public', metadata: { collection: ['root'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'nested', mediatype: 'texts', visibility: 'public', metadata: { collection: ['sub'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'direct', mediatype: 'texts', visibility: 'public', metadata: { collection: ['root'] }, createIfAbsent: true });
      await repo.putFileRevision(rev('nested', 'a.txt', 10));
      await repo.putFileRevision(rev('nested', 'b.txt', 20));
      await repo.putFileRevision(rev('direct', 'x.txt', 5));
      const app = serverWithDb();
      const rootRes = await app.inject({ method: 'GET', url: '/services/collection-stats/root' });
      // Whole subtree: direct (1 file, 5) + nested (2 files, 30) = 2 content items / 3 files / 35 bytes.
      expect(rootRes.json()).toEqual({ item_count: 2, file_count: 3, storage_size: '35' });
      const subRes = await app.inject({ method: 'GET', url: '/services/collection-stats/sub' });
      // The sub-collection alone: just the nested item (2 files / 30 bytes).
      expect(subRes.json()).toEqual({ item_count: 1, file_count: 2, storage_size: '30' });
      await app.close();
    });

    it('is cycle-safe: a↔b collections terminate and count each item once', async () => {
      // a and b are collections, each a member of the other (a 2-cycle). One content item under each.
      await repo.ensureItem({ identifier: 'a', mediatype: 'collection', visibility: 'public', metadata: { collection: ['b'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'b', mediatype: 'collection', visibility: 'public', metadata: { collection: ['a'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'a-item', mediatype: 'texts', visibility: 'public', metadata: { collection: ['a'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'b-item', mediatype: 'texts', visibility: 'public', metadata: { collection: ['b'] }, createIfAbsent: true });
      await repo.putFileRevision(rev('a-item', 'f.txt', 7));
      await repo.putFileRevision(rev('b-item', 'g.txt', 9));
      const app = serverWithDb();
      // The WITH RECURSIVE CTE uses UNION (not UNION ALL), so the a→b→a cycle terminates; each item once.
      const res = await app.inject({ method: 'GET', url: '/services/collection-stats/a' });
      expect(res.json()).toEqual({ item_count: 2, file_count: 2, storage_size: '16' });
      await app.close();
    });

    it('excludes a private sub-collection (and its content) and private direct content', async () => {
      await repo.ensureItem({ identifier: 'rootv', mediatype: 'collection', visibility: 'public', metadata: { title: ['RootV'] }, createIfAbsent: true });
      // A PRIVATE sub-collection: not traversed, so its (public) content is excluded too.
      await repo.ensureItem({ identifier: 'subpriv', mediatype: 'collection', visibility: 'private', metadata: { collection: ['rootv'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'subpriv-item', mediatype: 'texts', visibility: 'public', metadata: { collection: ['subpriv'] }, createIfAbsent: true });
      await repo.putFileRevision(rev('subpriv-item', 'hidden.txt', 9999));
      // A PRIVATE content item directly under root: excluded.
      await repo.ensureItem({ identifier: 'privdirect', mediatype: 'texts', visibility: 'private', metadata: { collection: ['rootv'] }, createIfAbsent: true });
      await repo.putFileRevision(rev('privdirect', 'secret.txt', 8888));
      // A PUBLIC content item directly under root: the only thing that should count.
      await repo.ensureItem({ identifier: 'pubdirect', mediatype: 'texts', visibility: 'public', metadata: { collection: ['rootv'] }, createIfAbsent: true });
      await repo.putFileRevision(rev('pubdirect', 'ok.txt', 3));
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/services/collection-stats/rootv' });
      // Only pubdirect: 1 item / 1 file / 3 bytes. Private sub-collection content + private direct item excluded.
      expect(res.json()).toEqual({ item_count: 1, file_count: 1, storage_size: '3' });
      await app.close();
    });

    it('counts a diamond item (member of two sub-collections) once', async () => {
      await repo.ensureItem({ identifier: 'rootd', mediatype: 'collection', visibility: 'public', metadata: { title: ['RootD'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'sub1', mediatype: 'collection', visibility: 'public', metadata: { collection: ['rootd'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'sub2', mediatype: 'collection', visibility: 'public', metadata: { collection: ['rootd'] }, createIfAbsent: true });
      // One content item that is a member of BOTH sub-collections — reachable via two paths.
      await repo.ensureItem({ identifier: 'shared', mediatype: 'texts', visibility: 'public', metadata: { collection: ['sub1', 'sub2'] }, createIfAbsent: true });
      await repo.putFileRevision(rev('shared', 'd.txt', 4));
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/services/collection-stats/rootd' });
      // Counted ONCE despite the two paths: 1 item / 1 file / 4 bytes.
      expect(res.json()).toEqual({ item_count: 1, file_count: 1, storage_size: '4' });
      await app.close();
    });
  });

  describe('search sort=downloads ranks by the merged (effective) value (STATS-05)', () => {
    // with-meta: imported `downloads` metadata = 50, no live downloads.
    // live-only: NO downloads metadata, but 100 live-counted downloads on the column — it must rank
    // FIRST under sort=-downloads because that is the count actually displayed (merged value).
    async function seedDownloads(): Promise<void> {
      await repo.ensureItem({ identifier: 'with-meta', mediatype: 'texts', visibility: 'public', metadata: { title: ['Doc Fifty'], downloads: ['50'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'live-only', mediatype: 'texts', visibility: 'public', metadata: { title: ['Doc Hundred'] }, createIfAbsent: true });
      await repo.putFileRevision(rev('live-only', 'f.bin', 1));
      for (let i = 0; i < 100; i++) await repo.recordDownload('live-only', 'f.bin');
    }

    it('browse path (no text): rows=1 returns the truly-highest, matching the displayed count', async () => {
      await seedDownloads();
      const res = await repo.search({ rows: 1, mediatype: 'texts', sort: { field: 'downloads', dir: 'desc' } });
      expect(res.docs.map((d) => d.identifier)).toEqual(['live-only']);
      expect(res.docs[0]!.downloads).toBe(100);
    });

    it('full-text path: rows=1 ranks the live-column item above the lower metadata item', async () => {
      await seedDownloads();
      const res = await repo.search({ rows: 1, text: 'Doc', sort: { field: 'downloads', dir: 'desc' } });
      expect(res.docs.map((d) => d.identifier)).toEqual(['live-only']);
      expect(res.docs[0]!.downloads).toBe(100);
    });
  });

  describe('out-of-int8-range downloads metadata does not 500 the download sort (REINSPECT-04)', () => {
    // 9223372036854775808 = 2^63, one past the signed-64-bit max. The `~ '^[0-9]+$'` guard admits it,
    // and the OLD `::bigint` cast overflowed and raised — 500-ing EVERY download-sorted browse/FTS
    // query for ALL users. `::numeric` (arbitrary precision) orders it without overflow.
    const OVERFLOW = '9223372036854775808';

    async function seedOverflow(): Promise<void> {
      await repo.ensureItem({ identifier: 'overflow', mediatype: 'texts', visibility: 'public', metadata: { title: ['Doc Overflow'], downloads: [OVERFLOW] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'small', mediatype: 'texts', visibility: 'public', metadata: { title: ['Doc Small'], downloads: ['5'] }, createIfAbsent: true });
    }

    it('browse path (no text) returns 200 and ranks the huge value first, not a 500', async () => {
      await seedOverflow();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*:*&sort=-downloads&rows=10' });
      expect(res.statusCode).toBe(200); // was a 500 under ::bigint overflow
      expect(res.json().response.docs[0].identifier).toBe('overflow');
      await app.close();
    });

    it('full-text path returns 200 and ranks the huge value first, not a 500', async () => {
      await seedOverflow();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=Doc&sort=-downloads' });
      expect(res.statusCode).toBe(200);
      expect(res.json().response.docs[0].identifier).toBe('overflow');
      await app.close();
    });

    it('repo.search (browseByDownloads) also tolerates the out-of-range value', async () => {
      await seedOverflow();
      const res = await repo.search({ rows: 10, mediatype: 'texts', sort: { field: 'downloads', dir: 'desc' } });
      expect(res.docs.map((d) => d.identifier)).toEqual(['overflow', 'small']);
    });
  });

  describe('multivalue downloads: FIRST authored value drives display AND sort (REINSPECT-03)', () => {
    // SQL used MAX(downloads) for the projection — divergent from the FIRST-authored value the
    // browse/memory paths show. Now every path uses the first authored value, so a [10, 999] item
    // displays and sorts as 10 (below a 50), not 999.
    async function seedMulti(): Promise<void> {
      await repo.ensureItem({ identifier: 'multi', mediatype: 'texts', visibility: 'public', metadata: { title: ['Doc Multi'], downloads: ['10', '999'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'fifty', mediatype: 'texts', visibility: 'public', metadata: { title: ['Doc Fifty'], downloads: ['50'] }, createIfAbsent: true });
    }

    it('browse path: the multivalue item displays 10 and ranks below the 50', async () => {
      await seedMulti();
      const res = await repo.search({ rows: 10, mediatype: 'texts', sort: { field: 'downloads', dir: 'desc' } });
      expect(res.docs.map((d) => d.identifier)).toEqual(['fifty', 'multi']);
      expect(res.docs.find((d) => d.identifier === 'multi')!.downloads).toBe(10);
    });

    it('full-text path: same — first authored value (10), not MAX (999)', async () => {
      await seedMulti();
      const res = await repo.search({ rows: 10, text: 'Doc', sort: { field: 'downloads', dir: 'desc' } });
      expect(res.docs.map((d) => d.identifier)).toEqual(['fifty', 'multi']);
      expect(res.docs.find((d) => d.identifier === 'multi')!.downloads).toBe(10);
    });
  });
});
