import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { guessMediatype, loadConfig } from '@ia-foss/core';
import { PrismaClient } from '@ia-foss/db';
import { buildServer } from '../server.js';
import { PrismaItemRepository } from './prisma.js';
import { lockCandidates } from '../native/lockedFiles.js';
import { AddedNameError, ItemDarkenedError, ItemNotOwnedError, type PutRevisionInput } from './types.js';

/**
 * DB-backed suite for the repo-layer correctness fixes (CONTRACT §6):
 *   A — concurrent putFileRevision item_size accounting is race-free (§6.1).
 *   B — ensureItem({key: []}) deletes the key's metadata rows (§6.3).
 *   C — collection:<id> search filter (§6.1 membership).
 *
 * Gated on `ITEMS_TEST_DATABASE_URL` exactly like `db.test.ts`: unset ⇒ the whole suite skips so
 * the default (no-DB) run stays green; set ⇒ a hard guard refuses any DB not ending in `_test`,
 * and every test starts from a truncated schema.
 *
 * Run (inside the project's dev container):
 *   ITEMS_TEST_DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items_test" \
 *     DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items" \
 *     pnpm exec vitest run src/repo/prisma.db.test.ts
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

const rev = (identifier: string, filename: string, size: number): PutRevisionInput => ({
  identifier,
  filename,
  sha256: `sha256-${identifier}-${filename}`,
  md5: `md5-${identifier}-${filename}`,
  sha1: `sha1-${identifier}-${filename}`,
  size: BigInt(size),
});

describeDb('PrismaItemRepository repo-layer fixes (CONTRACT §6)', () => {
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
      'TRUNCATE items.item, items.item_file, items.file_revision, items.metadata_field, ' +
        'items.derive_task, items.takedown, items.quota, items.audit_log RESTART IDENTITY CASCADE;',
    );
  });

  function serverWithDb(): FastifyInstance {
    return buildServer(loadConfig(testEnv), { repo });
  }

  describe('A — concurrent item_size accounting (TOCTOU, §6.1)', () => {
    it('two parallel putFileRevision on one item ⇒ item_size = sum of BOTH files', async () => {
      await repo.ensureItem({ identifier: 'conc', mediatype: 'data', visibility: 'public', createIfAbsent: true });

      // The importer publishes files concurrently (default concurrency 2). Before the item-row
      // lock, each transaction recomputed item_size seeing only its own uncommitted file, then
      // overwrote the total — dropping one file's bytes.
      await Promise.all([
        repo.putFileRevision(rev('conc', 'a.bin', 10)),
        repo.putFileRevision(rev('conc', 'b.bin', 25)),
      ]);

      const row = await prisma.item.findUniqueOrThrow({ where: { identifier: 'conc' } });
      expect(row.itemSize).toBe(35n);

      const item = await repo.getItem('conc');
      expect(item!.files.get('a.bin')?.currentRevision?.size).toBe(10n);
      expect(item!.files.get('b.bin')?.currentRevision?.size).toBe(25n);
    });

    it('holds under repeated parallel batches (fresh item each round)', async () => {
      for (let n = 0; n < 5; n++) {
        const id = `conc-${n}`;
        await repo.ensureItem({ identifier: id, mediatype: 'data', visibility: 'public', createIfAbsent: true });
        await Promise.all([
          repo.putFileRevision(rev(id, 'f1', 100)),
          repo.putFileRevision(rev(id, 'f2', 200)),
        ]);
        const row = await prisma.item.findUniqueOrThrow({ where: { identifier: id } });
        expect(row.itemSize).toBe(300n);
      }
    });
  });

  describe('B — ensureItem empty value list removes the key (§6.3)', () => {
    it('set subject=[a,b], then ensureItem({subject: []}) ⇒ subject rows are gone', async () => {
      await repo.ensureItem({
        identifier: 'rm',
        mediatype: 'texts',
        visibility: 'public',
        metadata: { subject: ['a', 'b'], title: ['Keep Me'] },
        createIfAbsent: true,
      });
      expect((await repo.getItem('rm'))!.metadata.subject).toEqual(['a', 'b']);

      await repo.ensureItem({ identifier: 'rm', metadata: { subject: [] }, createIfAbsent: false });

      const item = await repo.getItem('rm');
      expect(item!.metadata.subject).toBeUndefined();
      expect(item!.metadata.title).toEqual(['Keep Me']); // non-empty keys untouched

      // No metadata_field rows remain for the removed key.
      const subjectRow = await prisma.metadataField.findFirst({
        where: { item: { identifier: 'rm' }, key: 'subject' },
      });
      expect(subjectRow).toBeNull();
    });
  });

  describe('C — collection:<id> search filter (§6.1 membership)', () => {
    async function seedCollection(): Promise<void> {
      await repo.ensureItem({
        identifier: 'demo-library',
        mediatype: 'collection',
        visibility: 'public',
        metadata: { title: ['Demo Library'] },
        createIfAbsent: true,
      });
      await repo.ensureItem({
        identifier: 'member-image',
        mediatype: 'image',
        visibility: 'public',
        metadata: { title: ['A Member Image'], collection: ['demo-library', 'other-coll'] },
        createIfAbsent: true,
      });
      await repo.ensureItem({
        identifier: 'member-text',
        mediatype: 'texts',
        visibility: 'public',
        metadata: { title: ['A Member Text'], collection: ['demo-library'] },
        createIfAbsent: true,
      });
      await repo.ensureItem({
        identifier: 'outsider',
        mediatype: 'texts',
        visibility: 'public',
        metadata: { title: ['Not A Member'], collection: ['other-coll'] },
        createIfAbsent: true,
      });
    }

    const idsOf = (res: { json: () => { response: { docs: { identifier: string }[] } } }) =>
      res.json().response.docs.map((d) => d.identifier).sort();

    it('repo.search filters to members only (browse path)', async () => {
      await seedCollection();
      const res = await repo.search({ rows: 50, collection: ['demo-library'] });
      expect(res.docs.map((d) => d.identifier).sort()).toEqual(['member-image', 'member-text']);
      expect(res.numFound).toBe(2);
    });

    it('collection: combines with mediatype: (browse path)', async () => {
      await seedCollection();
      const res = await repo.search({ rows: 50, collection: ['demo-library'], mediatype: 'image' });
      expect(res.docs.map((d) => d.identifier)).toEqual(['member-image']);
    });

    it('ANDs repeated collection ids — member of EVERY id (browse path)', async () => {
      await seedCollection();
      // member-image ∈ {demo-library, other-coll}; member-text ∈ {demo-library} only.
      const res = await repo.search({ rows: 50, collection: ['demo-library', 'other-coll'] });
      expect(res.docs.map((d) => d.identifier)).toEqual(['member-image']);
      expect(res.numFound).toBe(1);
    });

    it('ANDs repeated collection ids via GET /advancedsearch.php (full-text path with text)', async () => {
      await seedCollection();
      const app = serverWithDb();
      const res = await app.inject({
        method: 'GET',
        url:
          '/advancedsearch.php?q=' +
          encodeURIComponent('collection:demo-library AND collection:other-coll AND member'),
      });
      expect(idsOf(res)).toEqual(['member-image']);
      await app.close();
    });

    it('collection: combines with free text (full-text path)', async () => {
      await seedCollection();
      const res = await repo.search({ rows: 50, collection: ['demo-library'], text: 'member' });
      expect(res.docs.map((d) => d.identifier).sort()).toEqual(['member-image', 'member-text']);
    });

    it('collection: combines with the downloads sort (browseByDownloads path)', async () => {
      await seedCollection();
      const res = await repo.search({ rows: 50, collection: ['demo-library'], sort: { field: 'downloads', dir: 'desc' } });
      expect(res.docs.map((d) => d.identifier).sort()).toEqual(['member-image', 'member-text']);
    });

    it('GET /advancedsearch.php?q=collection:<id> returns members only', async () => {
      await seedCollection();
      const app = serverWithDb();
      const res = await app.inject({
        method: 'GET',
        url: '/advancedsearch.php?q=' + encodeURIComponent('collection:demo-library'),
      });
      expect(res.statusCode).toBe(200);
      expect(idsOf(res)).toEqual(['member-image', 'member-text']);
      expect(res.json().response.numFound).toBe(2);
      await app.close();
    });

    it('GET /advancedsearch.php combining collection: + mediatype:', async () => {
      await seedCollection();
      const app = serverWithDb();
      const res = await app.inject({
        method: 'GET',
        url: '/advancedsearch.php?q=' + encodeURIComponent('collection:demo-library AND mediatype:image'),
      });
      expect(idsOf(res)).toEqual(['member-image']);
      await app.close();
    });

    it('a non-member collection id matches nothing', async () => {
      await seedCollection();
      const res = await repo.search({ rows: 50, collection: ['no-such-collection'] });
      expect(res.numFound).toBe(0);
    });
  });

  describe('D — darken (moderation 451) exclusion + 451 read paths (SQL, D27)', () => {
    async function darken(identifier: string): Promise<void> {
      await prisma.item.update({ where: { identifier }, data: { darkenedAt: new Date() } });
    }

    it('a darkened item drops out of search (browse, full-text, downloads) + /advancedsearch.php', async () => {
      await repo.ensureItem({
        identifier: 'darkme',
        mediatype: 'texts',
        visibility: 'public',
        metadata: { title: ['Darken Target'], downloads: ['9'] },
        createIfAbsent: true,
      });
      // Live: present in every search path.
      expect((await repo.search({ rows: 50 })).docs.map((d) => d.identifier)).toContain('darkme');
      expect((await repo.search({ rows: 50, text: 'darken' })).docs.map((d) => d.identifier)).toContain('darkme');

      await darken('darkme');

      expect((await repo.search({ rows: 50 })).docs.map((d) => d.identifier)).not.toContain('darkme');
      expect((await repo.search({ rows: 50, text: 'darken' })).docs.map((d) => d.identifier)).not.toContain('darkme');
      expect(
        (await repo.search({ rows: 50, sort: { field: 'downloads', dir: 'desc' } })).docs.map((d) => d.identifier),
      ).not.toContain('darkme');
      // Facets no longer count it.
      expect((await repo.searchFacets({ rows: 50 })).find((f) => f.mediatype === 'texts')).toBeUndefined();

      const app = serverWithDb();
      const search = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*:*&rows=50' });
      const searchIds = (search.json() as { response: { docs: { identifier: string }[] } }).response.docs.map(
        (d) => d.identifier,
      );
      expect(searchIds).not.toContain('darkme');
      await app.close();
    });

    it('/metadata and /download return 451 for a darkened item (not {} / 404)', async () => {
      await repo.ensureItem({
        identifier: 'darkbytes',
        mediatype: 'data',
        visibility: 'public',
        metadata: { title: ['Secret'] },
        createIfAbsent: true,
      });
      await repo.putFileRevision(rev('darkbytes', 'f.bin', 11));
      await darken('darkbytes');

      const app = serverWithDb();
      const meta = await app.inject({ method: 'GET', url: '/metadata/darkbytes' });
      expect(meta.statusCode).toBe(451);
      expect((meta.json() as { reason?: string }).reason).toBe('removed_for_legal_reasons');
      const dl = await app.inject({ method: 'GET', url: '/download/darkbytes/f.bin' });
      expect(dl.statusCode).toBe(451);
      await app.close();
    });

    it('a darkened member is excluded from collection-stats (public About tab)', async () => {
      await repo.ensureItem({
        identifier: 'coll', mediatype: 'collection', visibility: 'public',
        metadata: { title: ['Coll'] }, createIfAbsent: true,
      });
      for (const id of ['live-member', 'dark-member']) {
        await repo.ensureItem({
          identifier: id, mediatype: 'texts', visibility: 'public',
          metadata: { title: [id], collection: ['coll'] }, createIfAbsent: true,
        });
        await repo.putFileRevision(rev(id, 'a.txt', 100));
      }
      expect((await repo.getCollectionStats('coll')).item_count).toBe(2);

      await darken('dark-member');
      const stats = await repo.getCollectionStats('coll');
      expect(stats.item_count).toBe(1); // only the live member
      expect(stats.file_count).toBe(1);
      expect(stats.storage_size).toBe('100');
    });

    it('a darkened ROOT collection returns the all-zero aggregate, like an unknown id (#5)', async () => {
      await repo.ensureItem({
        identifier: 'rootcoll', mediatype: 'collection', visibility: 'public',
        metadata: { title: ['Root Coll'] }, createIfAbsent: true,
      });
      await repo.ensureItem({
        identifier: 'rc-member', mediatype: 'texts', visibility: 'public',
        metadata: { title: ['Member'], collection: ['rootcoll'] }, createIfAbsent: true,
      });
      await repo.putFileRevision(rev('rc-member', 'a.txt', 100));
      expect((await repo.getCollectionStats('rootcoll')).item_count).toBe(1);

      // Darkening the ROOT (the anchor of the recursive CTE) must seed no traversal ⇒ all zeros, so a
      // darkened collection never surfaces its own or its subtree's stats.
      await darken('rootcoll');
      const stats = await repo.getCollectionStats('rootcoll');
      expect(stats).toEqual({ item_count: 0, file_count: 0, storage_size: '0' });
    });

    it('WRITE FREEZE (#6): putFileRevision / deleteFile / ensureItem throw while darkened; revert clears', async () => {
      await repo.ensureItem({
        identifier: 'frozen', mediatype: 'data', visibility: 'public',
        metadata: { title: ['Frozen'] }, createIfAbsent: true,
      });
      await repo.putFileRevision(rev('frozen', 'a.bin', 10));
      await darken('frozen');

      // Every repo mutation is refused under the item-row lock (ItemDarkenedError → route 451).
      await expect(repo.putFileRevision(rev('frozen', 'b.bin', 20))).rejects.toBeInstanceOf(ItemDarkenedError);
      await expect(repo.deleteFile('frozen', 'a.bin', false)).rejects.toBeInstanceOf(ItemDarkenedError);
      await expect(
        repo.ensureItem({ identifier: 'frozen', metadata: { title: ['Hacked'] }, createIfAbsent: false }),
      ).rejects.toBeInstanceOf(ItemDarkenedError);
      // The darkened item's file list is unchanged (no mutation landed).
      expect([...(await repo.getItem('frozen'))!.files.keys()]).toEqual(['a.bin']);

      // REVERT (the sole writer allowed to mutate a darkened item): clear the marker directly, then
      // the previously-frozen writes succeed again.
      await prisma.item.update({ where: { identifier: 'frozen' }, data: { darkenedAt: null } });
      await repo.putFileRevision(rev('frozen', 'b.bin', 20));
      expect([...(await repo.getItem('frozen'))!.files.keys()].sort()).toEqual(['a.bin', 'b.bin']);
    });
  });

  describe('E — per-file details kept from an import (file_revision.fileMeta)', () => {
    const current = async (identifier: string, filename: string) =>
      (await repo.getItem(identifier))!.files.get(filename)!.currentRevision!;
    beforeEach(async () => {
      await repo.ensureItem({
        identifier: 'album', mediatype: 'audio', visibility: 'public',
        metadata: { title: ['Album'] }, createIfAbsent: true,
      });
    });

    it('putFileRevision stores the listed keys as short strings and reads them back; none ⇒ SQL NULL', async () => {
      const hostile = {
        title: 'Song', track: 3, length: '61.5',
        album: 'x'.repeat(9000), artist: { a: 1 }, name: 'evil.exe', sha1: 'evil', private: 'true',
      } as never;
      await repo.putFileRevision({ ...rev('album', '01.mp3', 10), fileMeta: hostile });
      await repo.putFileRevision(rev('album', 'plain.txt', 5));
      await repo.putFileRevision({ ...rev('album', 'junk.txt', 5), fileMeta: { name: 'evil' } as never });

      const wanted = { title: 'Song', track: '3', length: '61.5', album: 'x'.repeat(500) };
      expect((await current('album', '01.mp3')).fileMeta).toEqual(wanted);
      expect((await current('album', 'plain.txt')).fileMeta).toBeUndefined();
      const rows = await prisma.fileRevision.findMany({ where: { item: { identifier: 'album' } }, include: { file: true } });
      const byName = new Map(rows.map((r) => [r.file.filename, r.fileMeta]));
      expect(byName.get('01.mp3')).toEqual(wanted);
      expect(byName.get('plain.txt')).toBeNull();
      expect(byName.get('junk.txt')).toBeNull();
      // The file's own identity is untouched by anything in there.
      expect((await current('album', '01.mp3')).sha1).toBe('sha1-album-01.mp3');
    });

    it('a row holding anything else is still read through the list; /metadata serves only that', async () => {
      await repo.putFileRevision(rev('album', 'a.mp3', 10));
      await prisma.fileRevision.updateMany({
        where: { item: { identifier: 'album' } },
        data: { fileMeta: { title: 'T'.repeat(5000), name: 'evil.exe', sha1: 'evil', size: '0', track: { x: 1 }, extra: 'x' } },
      });
      expect((await current('album', 'a.mp3')).fileMeta).toEqual({ title: 'T'.repeat(500) });
      await prisma.fileRevision.updateMany({ where: { item: { identifier: 'album' } }, data: { fileMeta: ['title', 'x'] } });
      expect((await current('album', 'a.mp3')).fileMeta).toBeUndefined();
      await prisma.fileRevision.updateMany({
        where: { item: { identifier: 'album' } },
        data: { fileMeta: { title: 'Song', length: '9', name: 'evil.exe', md5: 'evil' } },
      });

      const app = serverWithDb();
      try {
        const res = await app.inject({ method: 'GET', url: '/metadata/album' });
        const entry = (res.json().files as Record<string, unknown>[])[0]!;
        expect(entry).toMatchObject({ name: 'a.mp3', md5: 'md5-album-a.mp3', sha1: 'sha1-album-a.mp3', size: '10', title: 'Song', length: '9' });
      } finally {
        await app.close();
      }
    });

    it('fillRevisionDetails fills only what the current revision lacks, and makes no new revision', async () => {
      const when = new Date('2023-12-03T00:00:00Z');
      await repo.putFileRevision(rev('album', 'bare.mp3', 10));
      await repo.putFileRevision({ ...rev('album', 'full.mp3', 10), mtime: new Date('2020-01-01T00:00:00Z'), fileMeta: { title: 'Kept' } });
      const sizeBefore = (await prisma.item.findUnique({ where: { identifier: 'album' } }))!.itemSize;

      expect(await repo.fillRevisionDetails({ identifier: 'album', filename: 'bare.mp3', mtime: when, fileMeta: { title: 'One', track: '1' } })).toBe(true);
      expect(await repo.fillRevisionDetails({ identifier: 'album', filename: 'full.mp3', mtime: when, fileMeta: { title: 'New' } })).toBe(false);
      // A second go changes nothing; a file or item that is not there is simply not repaired.
      expect(await repo.fillRevisionDetails({ identifier: 'album', filename: 'bare.mp3', mtime: new Date(), fileMeta: { title: 'Two' } })).toBe(false);
      expect(await repo.fillRevisionDetails({ identifier: 'album', filename: 'nope.mp3', mtime: when })).toBe(false);
      expect(await repo.fillRevisionDetails({ identifier: 'nope', filename: 'bare.mp3', mtime: when })).toBe(false);
      expect(await repo.fillRevisionDetails({ identifier: 'album', filename: 'bare.mp3', fileMeta: { name: 'evil' } as never })).toBe(false);

      const bare = await current('album', 'bare.mp3');
      expect(bare.mtime).toEqual(when);
      expect(bare.fileMeta).toEqual({ title: 'One', track: '1' });
      expect(bare.revision).toBe(1);
      const full = await current('album', 'full.mp3');
      expect(full.mtime).toEqual(new Date('2020-01-01T00:00:00Z'));
      expect(full.fileMeta).toEqual({ title: 'Kept' });
      expect(await prisma.fileRevision.count({ where: { item: { identifier: 'album' } } })).toBe(2);
      expect((await prisma.item.findUnique({ where: { identifier: 'album' } }))!.itemSize).toBe(sizeBefore);
    });

    it('fillRevisionDetails fills one of the two when only that one is missing; only the CURRENT revision', async () => {
      const when = new Date('2023-12-03T00:00:00Z');
      await repo.putFileRevision({ ...rev('album', 'a.mp3', 10) }); // revision 1: bare, superseded below
      await repo.putFileRevision({ ...rev('album', 'a.mp3', 12), sha256: 'second', mtime: when });
      expect(await repo.fillRevisionDetails({ identifier: 'album', filename: 'a.mp3', mtime: new Date(), fileMeta: { title: 'Now' } })).toBe(true);
      const item = (await repo.getItem('album'))!;
      const [first, second] = item.files.get('a.mp3')!.revisions;
      expect(first!.mtime).toBeUndefined();
      expect(first!.fileMeta).toBeUndefined();
      expect(second!.mtime).toEqual(when);
      expect(second!.fileMeta).toEqual({ title: 'Now' });
    });

    it('fillRevisionDetails is refused on a darkened item (WRITE FREEZE)', async () => {
      await repo.putFileRevision(rev('album', 'a.mp3', 10));
      await prisma.item.update({ where: { identifier: 'album' }, data: { darkenedAt: new Date() } });
      await expect(
        repo.fillRevisionDetails({ identifier: 'album', filename: 'a.mp3', mtime: new Date() }),
      ).rejects.toBeInstanceOf(ItemDarkenedError);
    });

    it('getItem: currentOnly gives the same current files, and keeps the revisions copies were made from', async () => {
      const first = await repo.putFileRevision({ ...rev('album', 'song.flac', 10), fileMeta: { title: 'One' } });
      await repo.putFileRevision({ ...rev('album', 'song.flac', 11), sha256: 'second' });
      await repo.putFileRevision({ ...rev('album', 'song.mp3', 5), source: 'derivative', derivedFromId: first.id } as PutRevisionInput);
      await repo.putFileRevision(rev('album', 'other.txt', 3));
      const full = (await repo.getItem('album'))!;
      const lean = (await repo.getItem('album', { currentOnly: true }))!;
      expect([...lean.files.keys()]).toEqual([...full.files.keys()]);
      for (const [name, f] of full.files) expect([name, lean.files.get(name)!.currentRevision]).toEqual([name, f.currentRevision]);
      expect(full.files.get('song.flac')!.revisions.map((r) => r.revision)).toEqual([1, 2]);
      expect(lean.files.get('song.flac')!.revisions.map((r) => r.id)).toEqual([first.id]);
      expect(lean.files.get('other.txt')!.revisions).toEqual([]);
      expect(lockCandidates(lean)).toEqual(lockCandidates(full));
      expect(lockCandidates(lean).find((c) => c.name === 'song.mp3')!.original).toBe('song.flac');
      const one = (await repo.getItem('album', { onlyFiles: ['song.flac'] }))!;
      expect([...one.files.keys()]).toEqual(['song.flac']);
      expect(one.files.get('song.flac')).toEqual(full.files.get('song.flac'));
    });

    it('patchFileMeta changes the current revision\'s own fields all or nothing, under the lock; refused when darkened', async () => {
      await repo.putFileRevision({ ...rev('album', 'a.mp3', 10), fileMeta: { title: 'Song' } });
      await repo.putFileRevision(rev('album', 'b.mp3', 10));
      const sizeBefore = (await prisma.item.findUnique({ where: { identifier: 'album' } }))!.itemSize;
      const setTime = (t: string) => (cur: Record<string, string> | undefined) => ({ ...cur, 'rclone-mtime': t, name: 'x' }) as never;
      expect(await repo.patchFileMeta({ identifier: 'album', changes: [
        { filename: 'a.mp3', apply: setTime('2026-12-20T10:00:00Z') },
        { filename: 'b.mp3', apply: setTime('2026-12-21T10:00:00Z') },
      ] })).toBeNull();
      expect((await current('album', 'a.mp3')).fileMeta).toEqual({ title: 'Song', 'rclone-mtime': '2026-12-20T10:00:00Z' });
      expect((await current('album', 'b.mp3')).fileMeta).toEqual({ 'rclone-mtime': '2026-12-21T10:00:00Z' });
      // A missing file, or a change that throws, writes nothing at all.
      expect(await repo.patchFileMeta({ identifier: 'album', changes: [
        { filename: 'a.mp3', apply: () => undefined },
        { filename: 'nope.mp3', apply: () => undefined },
      ] })).toBe('nope.mp3');
      await expect(repo.patchFileMeta({ identifier: 'album', changes: [
        { filename: 'a.mp3', apply: () => undefined },
        { filename: 'b.mp3', apply: () => { throw new Error('bad patch'); } },
      ] })).rejects.toThrow('bad patch');
      expect((await current('album', 'a.mp3')).fileMeta).toEqual({ title: 'Song', 'rclone-mtime': '2026-12-20T10:00:00Z' });
      expect(await repo.patchFileMeta({ identifier: 'album', changes: [{ filename: 'a.mp3', apply: () => undefined }] })).toBeNull();
      expect((await current('album', 'a.mp3')).fileMeta).toBeUndefined();
      expect(await repo.patchFileMeta({ identifier: 'nope', changes: [{ filename: 'a.mp3', apply: () => undefined }] })).toBe('a.mp3');
      await expect(repo.patchFileMeta({ identifier: 'album', changes: [{ filename: 'b.mp3', apply: () => undefined }], onlyIfOwnedBy: 'someone-else' })).rejects.toBeInstanceOf(ItemNotOwnedError);
      expect(await prisma.fileRevision.count({ where: { item: { identifier: 'album' } } })).toBe(2);
      expect((await prisma.item.findUnique({ where: { identifier: 'album' } }))!.itemSize).toBe(sizeBefore);
      // Staff (an editor who does not own the item) leave a record.
      expect(await repo.patchFileMeta({ identifier: 'album', changes: [{ filename: 'b.mp3', apply: () => undefined }], editor: { userId: null, accessKey: 'STAFFKEY' } })).toBeNull();
      const record = await prisma.auditLog.findFirst({ where: { action: 'item.file.metadata.edit', target: 'album' } });
      expect(record?.detail).toEqual({ filenames: ['b.mp3'], staff: true });
      await prisma.item.update({ where: { identifier: 'album' }, data: { darkenedAt: new Date() } });
      await expect(repo.patchFileMeta({ identifier: 'album', changes: [{ filename: 'a.mp3', apply: () => undefined }] })).rejects.toBeInstanceOf(ItemDarkenedError);
    });
  });
  describe('staff adding a file to someone else\'s item is recorded with the revision', () => {
    let owner: string;
    let staff: string;
    beforeEach(async () => {
      await prisma.$executeRawUnsafe('TRUNCATE auth."user" RESTART IDENTITY CASCADE;');
      owner = (await prisma.user.create({ data: { name: 'Owner', email: 'owner@example.org', emailVerified: true } })).id;
      staff = (await prisma.user.create({ data: { name: 'Mod', email: 'mod@example.org', emailVerified: true } })).id;
      await repo.ensureItem({ identifier: 'theirs', metadata: { title: ['Theirs'] }, createIfAbsent: true, createdById: owner });
    });

    it('a staff add and a staff replace each leave one record naming the revision; the owner\'s none', async () => {
      await repo.putFileRevision({ ...rev('theirs', 'a.txt', 3), editor: { userId: owner, accessKey: 'OWN' } });
      await repo.putFileRevision({ ...rev('theirs', 'b.txt', 4), editor: { userId: staff, accessKey: 'MOD' } });
      await repo.putFileRevision({ ...rev('theirs', 'a.txt', 5), sha256: 'second', editor: { userId: staff, accessKey: 'MOD' } });
      // An import (no editor) records nothing.
      await repo.putFileRevision(rev('theirs', 'c.txt', 6));
      const rows = await prisma.auditLog.findMany({ orderBy: { createdAt: 'asc' }, select: { actor: true, action: true, target: true, detail: true } });
      const item = (await repo.getItem('theirs'))!;
      expect(rows).toEqual([
        {
          actor: staff,
          action: 'item.file.upload',
          target: 'theirs',
          detail: { filename: 'b.txt', revision: 1, revisionId: item.files.get('b.txt')!.currentRevision!.id, staff: true },
        },
        {
          actor: staff,
          action: 'item.file.upload',
          target: 'theirs',
          detail: { filename: 'a.txt', revision: 2, revisionId: item.files.get('a.txt')!.currentRevision!.id, staff: true },
        },
      ]);
    });

    it('from the file editor, a name the item no longer allows is refused under the lock', async () => {
      await repo.putFileRevision(rev('theirs', 'docs/a.txt', 3));
      await repo.putFileRevision({ ...rev('theirs', 'cover.png', 3), source: 'derivative' });
      await expect(repo.putFileRevision({ ...rev('theirs', 'docs', 1), checkAdded: true })).rejects.toBeInstanceOf(AddedNameError);
      await expect(repo.putFileRevision({ ...rev('theirs', 'docs/a.txt/b', 1), checkAdded: true })).rejects.toBeInstanceOf(AddedNameError);
      await expect(repo.putFileRevision({ ...rev('theirs', 'cover.png', 1), checkAdded: true })).rejects.toBeInstanceOf(AddedNameError);
      const files = [...(await repo.getItem('theirs'))!.files.keys()].sort();
      expect(files).toEqual(['cover.png', 'docs/a.txt']);
      // A new name, and an original, are fine.
      await repo.putFileRevision({ ...rev('theirs', 'docs/b.txt', 1), checkAdded: true });
      await repo.putFileRevision({ ...rev('theirs', 'docs/a.txt', 4), sha256: 'again', checkAdded: true });
    });

    it('a revision that is refused leaves no record', async () => {
      await prisma.item.update({ where: { identifier: 'theirs' }, data: { darkenedAt: new Date() } });
      await expect(
        repo.putFileRevision({ ...rev('theirs', 'b.txt', 4), editor: { userId: staff, accessKey: 'MOD' } }),
      ).rejects.toBeInstanceOf(ItemDarkenedError);
      expect(await prisma.auditLog.count()).toBe(0);
    });
  });

  describe('F — an item whose kind nobody chose is filed by what its files are', () => {
    it('a bare upload starts as data and follows its own files; a chosen kind never moves', async () => {
      await repo.ensureItem({ identifier: 'bare', visibility: 'public', createIfAbsent: true });
      expect((await prisma.item.findUniqueOrThrow({ where: { identifier: 'bare' } })).mediatypeGuessed).toBe(true);
      await repo.putFileRevision(rev('bare', 'v/clip.info.json', 50));
      expect((await repo.getItem('bare'))!.mediatype).toBe('data');
      await repo.putFileRevision(rev('bare', 'v/clip.mp4', 5000));
      expect((await repo.getItem('bare'))!.mediatype).toBe('movies');
      // What the archive made from the files does not count.
      await repo.putFileRevision({ ...rev('bare', 'v/clip.flac', 90000), source: 'derivative' });
      expect((await repo.getItem('bare'))!.mediatype).toBe('movies');
      await repo.deleteFile('bare', 'v/clip.mp4', false);
      expect((await repo.getItem('bare'))!.mediatype).toBe('data');

      // A kind given later by the uploader (`ia metadata -m mediatype:texts`) is theirs from then on.
      await repo.ensureItem({ identifier: 'bare', metadata: { mediatype: ['texts'] } });
      await repo.putFileRevision(rev('bare', 'v/clip.mp4', 5000));
      expect((await repo.getItem('bare'))!.mediatype).toBe('texts');

      await repo.ensureItem({ identifier: 'chosen', mediatype: 'data', visibility: 'public', createIfAbsent: true });
      await repo.ensureItem({ identifier: 'told', metadata: { mediatype: ['texts'] }, visibility: 'public', createIfAbsent: true });
      await repo.putFileRevision(rev('chosen', 'clip.mp4', 5000));
      await repo.putFileRevision(rev('told', 'clip.mp4', 5000));
      expect((await repo.getItem('chosen'))!.mediatype).toBe('data');
      expect((await repo.getItem('told'))!.mediatype).toBe('texts');
    });

    it('the database guesses as guessMediatype does, name by name (it sums bytes per extension itself)', async () => {
      const cases: [string, number][][] = [
        [['a/.mp4', 900], ['x.txt', 100]], // a dotfile has no extension
        [['Movie.MKV', 600], ['n.', 400]], // upper case; a trailing dot is no extension
        [['dump.WARC.GZ', 10], ['x.gz', 1]], // .warc.gz is a web capture, another .gz is not
        [['a.b.c/d.flac', 10], ['a.b.c/readme', 9]], // dots in a folder name do not count
        [['p.pdf', 10], ['p_files.xml', 100], ['p_meta.xml', 100]], // bookkeeping files are left out
        [['İMAGE.JPG', 3], ['ımage.Jpeg', 3], ['a.mp3', 5]],
        [['.warc.gz', 5], ['warc.gz', 5]],
      ];
      for (const [i, files] of cases.entries()) {
        const id = `guess${i}`;
        await repo.ensureItem({ identifier: id, visibility: 'public', createIfAbsent: true });
        for (const [name, size] of files) await repo.putFileRevision(rev(id, name, size));
        const expected = guessMediatype(
          files.filter(([n]) => !n.endsWith('_meta.xml') && !n.endsWith('_files.xml')).map(([name, size]) => ({ name, size })),
        );
        expect([id, (await repo.getItem(id))!.mediatype]).toEqual([id, expected]);
      }
    });

    it('an upload keeps the size and the time of change; one file of an item can be loaded alone', async () => {
      await repo.ensureItem({ identifier: 'many', visibility: 'public', createIfAbsent: true });
      await repo.putFileRevision(rev('many', 'a.bin', 10));
      const before = (await prisma.item.findUniqueOrThrow({ where: { identifier: 'many' } })).updatedAt;
      await new Promise((r) => setTimeout(r, 20));
      await repo.putFileRevision(rev('many', 'b.bin', 25));
      await repo.putFileRevision({ ...rev('many', 'a.bin', 7), sha256: 'smaller' });
      const row = await prisma.item.findUniqueOrThrow({ where: { identifier: 'many' } });
      expect(row.itemSize).toBe(32n);
      expect(row.updatedAt.getTime()).toBeGreaterThan(before.getTime());
      const one = (await repo.getItem('many', { onlyFiles: ['a.bin'] }))!;
      expect([...one.files.keys()]).toEqual(['a.bin']);
      expect(one.files.get('a.bin')!.currentRevision!.size).toBe(7n);
      expect(one.files.get('a.bin')!.revisions.length).toBe(2);
      expect((await repo.getItem('many'))!.files.size).toBe(2);
    });
  });
});
