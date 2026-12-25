import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '@ia-foss/core';
import { PrismaClient } from '@ia-foss/db';
import { buildServer } from './server.js';
import { PrismaItemRepository } from './repo/prisma.js';
import { InMemoryKeypairVerifier } from './ias3/auth.js';
import { createTempBlobStore } from './storage/blobStore.js';

/**
 * DB-backed suite (CONTRACT §6): the PrismaItemRepository + the HTTP surfaces that read it
 * (`/metadata/{id}`, `/advancedsearch.php`) against a real Postgres *_test database.
 *
 * Gated on `ITEMS_TEST_DATABASE_URL`: when it is unset the whole suite is skipped, so the
 * default `pnpm test` run (no DB) stays green. When it IS set, a hard guard refuses any DB
 * whose name does not end in `_test`, then every test starts from a truncated schema.
 *
 * Run (inside the project's dev container):
 *   ITEMS_TEST_DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items_test" \
 *     pnpm --filter @ia-foss/api test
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

const md5hex = (b: Buffer | string) => createHash('md5').update(b).digest('hex');
const sha1hex = (b: Buffer | string) => createHash('sha1').update(b).digest('hex');
const sha256hex = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const sums = (b: Buffer) => ({ sha256: sha256hex(b), md5: md5hex(b), sha1: sha1hex(b), size: BigInt(b.length) });

describeDb('PrismaItemRepository + DB-backed HTTP surface (CONTRACT §6)', () => {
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

  describe('repository', () => {
    it('persists an item + file revision and reads it back', async () => {
      await repo.ensureItem({
        identifier: 'db-texts-1',
        mediatype: 'texts',
        visibility: 'public',
        metadata: { title: ['Hello DB'], subject: ['a', 'b'] },
        createIfAbsent: true,
      });
      const payload = Buffer.from('persisted bytes');
      await repo.putFileRevision({ identifier: 'db-texts-1', filename: 'f.pdf', format: 'Text PDF', ...sums(payload) });

      const item = await repo.getItem('db-texts-1');
      expect(item).not.toBeNull();
      expect(item!.mediatype).toBe('texts');
      expect(item!.visibility).toBe('public');
      expect(item!.metadata.title).toEqual(['Hello DB']);
      expect(item!.metadata.subject).toEqual(['a', 'b']);
      const file = item!.files.get('f.pdf');
      expect(file?.currentRevision?.revision).toBe(1);
      expect(file?.currentRevision?.md5).toBe(md5hex(payload));
      expect(file?.currentRevision?.sha256).toBe(sha256hex(payload));
      expect(file?.currentRevision?.state).toBe('complete');
    });

    it('ensureItem returns null when absent and createIfAbsent is false', async () => {
      expect(await repo.ensureItem({ identifier: 'nope', createIfAbsent: false })).toBeNull();
      expect(await repo.getItem('nope')).toBeNull();
    });

    it('overwrite = new revision + current-pointer flip, old revision retained (D24)', async () => {
      await repo.ensureItem({ identifier: 'ov', mediatype: 'data', visibility: 'public', createIfAbsent: true });
      const v1 = Buffer.from('version one');
      const v2 = Buffer.from('version two is longer');
      await repo.putFileRevision({ identifier: 'ov', filename: 'd.bin', ...sums(v1) });
      const r2 = await repo.putFileRevision({ identifier: 'ov', filename: 'd.bin', ...sums(v2) });

      expect(r2.revision).toBe(2);
      const item = await repo.getItem('ov');
      const file = item!.files.get('d.bin')!;
      // Current pointer flipped to rev 2; both revisions retained for history/fixity.
      expect(file.currentRevision!.revision).toBe(2);
      expect(file.currentRevision!.sha256).toBe(sha256hex(v2));
      expect(file.revisions.map((r) => r.revision)).toEqual([1, 2]);
      // item_size reflects the CURRENT revision only (CONTRACT §6.1).
      const row = await prisma.item.findUniqueOrThrow({ where: { identifier: 'ov' } });
      expect(row.itemSize).toBe(BigInt(v2.length));
    });

    it('deleteFile removes the logical file', async () => {
      await repo.ensureItem({ identifier: 'del', mediatype: 'data', visibility: 'public', createIfAbsent: true });
      await repo.putFileRevision({ identifier: 'del', filename: 'g.bin', ...sums(Buffer.from('x')) });
      expect(await repo.deleteFile('del', 'g.bin', true)).toBe(true);
      expect((await repo.getItem('del'))!.files.has('g.bin')).toBe(false);
      expect(await repo.deleteFile('del', 'g.bin', true)).toBe(false);
    });
  });

  describe('GET /metadata/{identifier}', () => {
    it('returns IA JSON (metadata + files) the UI consumes', async () => {
      await repo.ensureItem({
        identifier: 'db-meta',
        mediatype: 'image',
        visibility: 'public',
        metadata: { title: ['A Photo'], creator: ['Someone'] },
        createIfAbsent: true,
      });
      const payload = Buffer.from('jpeg-ish');
      await repo.putFileRevision({ identifier: 'db-meta', filename: 'p.jpg', format: 'JPEG', ...sums(payload) });

      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/metadata/db-meta' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.metadata.identifier).toBe('db-meta');
      expect(body.metadata.mediatype).toBe('image');
      expect(body.metadata.title).toBe('A Photo');
      expect(body.files_count).toBe(1);
      expect(body.files[0]).toMatchObject({ name: 'p.jpg', format: 'JPEG', md5: md5hex(payload), size: String(payload.length) });
      await app.close();
    });

    it('returns {} for an absent item', async () => {
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/metadata/ghost' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({});
      await app.close();
    });
  });

  describe('GET /advancedsearch.php', () => {
    async function seedSearchCorpus(): Promise<void> {
      await repo.ensureItem({ identifier: 'srch-dog-book', mediatype: 'texts', visibility: 'public', metadata: { title: ['The Dog Book'], downloads: ['7'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'srch-cat-photo', mediatype: 'image', visibility: 'public', metadata: { title: ['A Cat Photo'] }, createIfAbsent: true });
      await repo.ensureItem({ identifier: 'srch-dogs-movie', mediatype: 'movies', visibility: 'public', metadata: { title: ['Dogs on Film'] }, createIfAbsent: true });
      // Excluded from anon search: private + draft (authz BEFORE limit, §6/§4).
      await repo.ensureItem({ identifier: 'srch-secret-dog', mediatype: 'texts', visibility: 'private', metadata: { title: ['Secret Dog'] }, createIfAbsent: true });
      await prisma.item.create({ data: { identifier: 'srch-draft-dog', mediatype: 'texts', visibility: 'public', state: 'draft' } });
    }

    it('*:* returns all public+active docs in IA shape', async () => {
      await seedSearchCorpus();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*%3A*&rows=50' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.response.numFound).toBe(3);
      const ids = body.response.docs.map((d: { identifier: string }) => d.identifier).sort();
      expect(ids).toEqual(['srch-cat-photo', 'srch-dog-book', 'srch-dogs-movie']);
      await app.close();
    });

    it('free-text term matches identifier/title (case-insensitive contains)', async () => {
      await seedSearchCorpus();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=' + encodeURIComponent('(dog)') });
      const body = res.json();
      const ids = body.response.docs.map((d: { identifier: string }) => d.identifier).sort();
      // "dog" hits srch-dog-book (id+title) and srch-dogs-movie (id+title); excludes cat; excludes private/draft dogs.
      expect(ids).toEqual(['srch-dog-book', 'srch-dogs-movie']);
      await app.close();
    });

    it('mediatype:<x> filters, and a doc carries title/mediatype/downloads', async () => {
      await seedSearchCorpus();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=' + encodeURIComponent('(dog) AND mediatype:texts') });
      const body = res.json();
      expect(body.response.numFound).toBe(1);
      expect(body.response.docs[0]).toMatchObject({ identifier: 'srch-dog-book', title: 'The Dog Book', mediatype: 'texts', downloads: 7 });
      await app.close();
    });

    it('honors rows while numFound reflects the full match count', async () => {
      await seedSearchCorpus();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*%3A*&rows=2' });
      const body = res.json();
      expect(body.response.numFound).toBe(3);
      expect(body.response.docs).toHaveLength(2);
      await app.close();
    });

    it('excludes private and draft items from anonymous search', async () => {
      await seedSearchCorpus();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=' + encodeURIComponent('secret') });
      expect(res.json().response.numFound).toBe(0);
      await app.close();
    });

    // Pagination (IA `start`/`page`). Default order is identifier asc, so the three public docs
    // page deterministically as [cat-photo, dog-book, dogs-movie]. numFound stays the full count.
    it('start offsets into the ordered match set and echoes start', async () => {
      await seedSearchCorpus();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*%3A*&rows=1&start=1' });
      const body = res.json();
      expect(body.response.numFound).toBe(3);
      expect(body.response.start).toBe(1);
      expect(body.responseHeader.params.start).toBe('1');
      expect(body.response.docs.map((d: { identifier: string }) => d.identifier)).toEqual(['srch-dog-book']);
      await app.close();
    });

    it('page is a 1-based alias for start (page=N ⇒ start=(N-1)*rows)', async () => {
      await seedSearchCorpus();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*%3A*&rows=1&page=3' });
      const body = res.json();
      expect(body.response.start).toBe(2);
      expect(body.response.docs.map((d: { identifier: string }) => d.identifier)).toEqual(['srch-dogs-movie']);
      await app.close();
    });

    it('start past the end returns an empty page without changing numFound', async () => {
      await seedSearchCorpus();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*%3A*&rows=50&start=99' });
      const body = res.json();
      expect(body.response.numFound).toBe(3);
      expect(body.response.docs).toHaveLength(0);
      await app.close();
    });

    it('start paginates the full-text path too (ranked order, stable page)', async () => {
      await seedSearchCorpus();
      const app = serverWithDb();
      const all = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=' + encodeURIComponent('(dog)') + '&rows=50' });
      const allIds = all.json().response.docs.map((d: { identifier: string }) => d.identifier);
      const paged = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=' + encodeURIComponent('(dog)') + '&rows=1&start=1' });
      const body = paged.json();
      expect(body.response.numFound).toBe(2);
      expect(body.response.docs.map((d: { identifier: string }) => d.identifier)).toEqual([allIds[1]]);
      await app.close();
    });

    // Field selection (IA/Solr fl[]). Each doc carries ONLY the requested, projectable fields.
    it('fl[] returns only the requested fields, in order', async () => {
      await seedSearchCorpus();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=' + encodeURIComponent('mediatype:texts') + '&fl[]=identifier&fl[]=title' });
      const body = res.json();
      expect(body.response.docs[0]).toEqual({ identifier: 'srch-dog-book', title: 'The Dog Book' });
      expect(body.responseHeader.params.fl).toEqual(['identifier', 'title']);
      await app.close();
    });

    it('fl=a,b (comma form) also selects fields; unknown fields are dropped', async () => {
      await seedSearchCorpus();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=' + encodeURIComponent('mediatype:texts') + '&fl=' + encodeURIComponent('identifier,bogus') });
      const body = res.json();
      expect(body.response.docs[0]).toEqual({ identifier: 'srch-dog-book' });
      await app.close();
    });

    it('no fl ⇒ the default doc shape the UI consumes', async () => {
      await seedSearchCorpus();
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=' + encodeURIComponent('mediatype:texts') });
      const doc = res.json().response.docs[0];
      expect(doc).toMatchObject({ identifier: 'srch-dog-book', title: 'The Dog Book', mediatype: 'texts', downloads: 7 });
      expect(doc).toHaveProperty('views');
      expect(doc).toHaveProperty('favorites');
      await app.close();
    });

    // Full-text search behaviour the old identifier/title "contains" could not do: query-side
    // stemming, matching the body fields (description/subject/creator), weighted ranking, and
    // websearch_to_tsquery operators. (CONTRACT §6 — Postgres FTS.)
    async function seedFtsCorpus(): Promise<void> {
      await repo.ensureItem({
        identifier: 'fts-time-machine',
        mediatype: 'texts',
        visibility: 'public',
        metadata: { title: ['The Time Machine'], description: ['A traveller journeys through time.'] },
        createIfAbsent: true,
      });
      await repo.ensureItem({
        identifier: 'fts-war-worlds',
        mediatype: 'texts',
        visibility: 'public',
        // "machines" lives only in the description — unreachable by the old title-only contains.
        metadata: { title: ['The War of the Worlds'], description: ['Martian machines invade Earth.'] },
        createIfAbsent: true,
      });
      await repo.ensureItem({
        identifier: 'fts-garden',
        mediatype: 'texts',
        visibility: 'public',
        metadata: { title: ['The Secret Garden'], subject: ['horticulture', 'children'] },
        createIfAbsent: true,
      });
    }

    it('stems the query and matches body fields (singular title + description)', async () => {
      await seedFtsCorpus();
      const app = serverWithDb();
      // Plural query "machines": stems to match the singular title "…Machine", and the
      // description "Martian machines…". A substring "contains" would match neither.
      const res = await app.inject({
        method: 'GET',
        url: '/advancedsearch.php?q=' + encodeURIComponent('machines'),
      });
      const ids = res
        .json()
        .response.docs.map((d: { identifier: string }) => d.identifier)
        .sort();
      expect(ids).toEqual(['fts-time-machine', 'fts-war-worlds']);
      await app.close();
    });

    it('ranks a title hit above a body-only hit for the same term', async () => {
      await seedFtsCorpus();
      const app = serverWithDb();
      // "machine" is in fts-time-machine's title (weight A) and fts-war-worlds' description
      // (weight C) → the title hit ranks first.
      const res = await app.inject({
        method: 'GET',
        url: '/advancedsearch.php?q=' + encodeURIComponent('machine'),
      });
      const ids = res.json().response.docs.map((d: { identifier: string }) => d.identifier);
      expect(ids[0]).toBe('fts-time-machine');
      expect(ids).toContain('fts-war-worlds');
      await app.close();
    });

    it('matches repeated subject metadata', async () => {
      await seedFtsCorpus();
      const app = serverWithDb();
      const res = await app.inject({
        method: 'GET',
        url: '/advancedsearch.php?q=' + encodeURIComponent('horticulture'),
      });
      const body = res.json();
      expect(body.response.numFound).toBe(1);
      expect(body.response.docs[0].identifier).toBe('fts-garden');
      await app.close();
    });

    it('honors websearch_to_tsquery exclusion (term -other)', async () => {
      await seedFtsCorpus();
      const app = serverWithDb();
      // "machine -war" keeps the Time Machine, drops The War of the Worlds.
      const res = await app.inject({
        method: 'GET',
        url: '/advancedsearch.php?q=' + encodeURIComponent('machine -war'),
      });
      const body = res.json();
      expect(body.response.numFound).toBe(1);
      expect(body.response.docs[0].identifier).toBe('fts-time-machine');
      await app.close();
    });
  });

  describe('ias3 PUT → Postgres (end-to-end write path, CONTRACT §7)', () => {
    it('persists an uploaded item + file revision, then reads it back via /metadata', async () => {
      const verifier = new InMemoryKeypairVerifier();
      // No auth.user row backs this key, so the item it creates has no owner; only staff may then
      // write to an ownerless item, hence the admin role.
      verifier.addKey('DBACCESS', 'DBSECRET', { scopes: ['upload'], role: 'admin' });
      const app = buildServer(loadConfig(testEnv), {
        repo,
        blobStore: createTempBlobStore(),
        keypairVerifier: verifier,
      });

      const payload = Buffer.from('ias3 upload persisted to postgres\n');
      const put = await app.inject({
        method: 'PUT',
        url: '/db-upload-item/doc.txt',
        headers: {
          authorization: 'LOW DBACCESS:DBSECRET',
          'content-type': 'application/octet-stream',
          'x-archive-auto-make-bucket': '1',
          'x-archive-meta00-title': 'uri(Uploaded%20Doc)',
          'x-archive-meta00-mediatype': 'texts',
        },
        payload,
      });
      expect(put.statusCode).toBe(200);
      expect(put.headers['etag']).toBe(`"${md5hex(payload)}"`);

      // Row landed in Postgres (not just the in-process repo cache).
      const row = await prisma.item.findUniqueOrThrow({
        where: { identifier: 'db-upload-item' },
        include: { files: { include: { currentRevision: true } } },
      });
      expect(row.mediatype).toBe('texts');
      expect(row.files[0]?.currentRevision?.payloadSha256).toBe(sha256hex(payload));

      const meta = await app.inject({ method: 'GET', url: '/metadata/db-upload-item' });
      const body = meta.json();
      expect(body.metadata.title).toBe('Uploaded Doc');
      expect(body.metadata.mediatype).toBe('texts');
      expect(body.files[0]).toMatchObject({ name: 'doc.txt', md5: md5hex(payload), size: String(payload.length) });
      await app.close();
    });
  });

  describe('GET /advancedsearch.php sort (CONTRACT §6)', () => {
    beforeEach(async () => {
      // Three public items sharing the term "widget", with distinct downloads and createdAt so
      // both sort fields are unambiguous (DB now() would otherwise race across inserts).
      for (const [id, downloads] of [
        ['sort-a', '5'],
        ['sort-b', '100'],
        ['sort-c', '20'],
      ] as const) {
        await repo.ensureItem({
          identifier: id,
          mediatype: 'texts',
          visibility: 'public',
          metadata: { title: [`Widget ${id}`], downloads: [downloads] },
          createIfAbsent: true,
        });
      }
      await prisma.item.update({ where: { identifier: 'sort-a' }, data: { createdAt: new Date('2026-01-01T00:00:00Z') } });
      await prisma.item.update({ where: { identifier: 'sort-b' }, data: { createdAt: new Date('2026-02-01T00:00:00Z') } });
      await prisma.item.update({ where: { identifier: 'sort-c' }, data: { createdAt: new Date('2026-03-01T00:00:00Z') } });
    });

    const idsOf = (res: { json: () => { response: { docs: { identifier: string }[] } } }) =>
      res.json().response.docs.map((d) => d.identifier);

    it('sort=-downloads orders the browse path by download count', async () => {
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*%3A*&sort=-downloads' });
      expect(idsOf(res)).toEqual(['sort-b', 'sort-c', 'sort-a']);
      await app.close();
    });

    it('sort=-downloads orders the full-text path by download count', async () => {
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=widget&sort=-downloads' });
      expect(idsOf(res)).toEqual(['sort-b', 'sort-c', 'sort-a']);
      await app.close();
    });

    it('sort=-publicdate orders the browse path newest-first by createdAt', async () => {
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*%3A*&sort=-publicdate' });
      expect(idsOf(res)).toEqual(['sort-c', 'sort-b', 'sort-a']);
      await app.close();
    });

    it('sort=publicdate (asc) orders the full-text path oldest-first', async () => {
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=widget&sort=publicdate' });
      expect(idsOf(res)).toEqual(['sort-a', 'sort-b', 'sort-c']);
      await app.close();
    });

    it('the rows limit applies AFTER the sort (global top-N, numFound unaffected)', async () => {
      const app = serverWithDb();
      const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*%3A*&sort=-downloads&rows=2' });
      expect(idsOf(res)).toEqual(['sort-b', 'sort-c']);
      expect(res.json().response.numFound).toBe(3);
      await app.close();
    });
  });
});
