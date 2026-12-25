import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@ia-foss/db';
import { parseQuery } from '../routes/search.js';
import { InMemoryItemRepository } from './memory.js';
import { isStatementTimeout, PrismaItemRepository } from './prisma.js';
import type { ItemRepository, SearchQuery } from './types.js';

/**
 * archive.org field queries — `subject:"x"`, `creator:"x"`, `language:x`, `year:1999` — must select
 * the SAME items in every search path (browse, ordered browse, downloads order, full text, scrape,
 * scrape count, facet counts) and in BOTH repositories. One matrix, run against each.
 * The database half is gated on ITEMS_TEST_DATABASE_URL like the other *.db tests.
 */
const TEST_DB_URL = process.env.ITEMS_TEST_DATABASE_URL;
if (TEST_DB_URL && !new URL(TEST_DB_URL).pathname.replace(/\?.*$/, '').endsWith('_test')) {
  throw new Error('Refusing to run destructive DB tests: the database name must end in _test.');
}

const ITEMS: Array<[string, string, 'public' | 'private', Record<string, string[]>]> = [
  ['alice', 'texts', 'public', { title: ['Alice in Wonderland'], creator: ['Lewis Carroll'], subject: ['Fantasy', 'Children'], language: ['eng'], date: ['1865-11-26'] }],
  ['glass', 'texts', 'public', { title: ['Through the Looking-Glass'], creator: ['lewis carroll '], subject: ['fantasy'], language: ['eng'], year: ['1871'], date: ['1999-01-01'] }],
  ['time', 'texts', 'public', { title: ['The Time Machine'], creator: ['H. G. Wells'], subject: ['Science fiction'], language: ['eng'], date: ['1895'] }],
  ['song', 'audio', 'public', { title: ['A Fantasy Song'], creator: ['Someone'], subject: ['Music'], language: ['fra'], date: ['c. 1865'] }],
  ['undated', 'image', 'public', { title: ['Undated Fantasy picture'], subject: ['Fantasy art'], year: ['n.d.'], date: ['0865'] }],
  ['hidden', 'texts', 'private', { title: ['Hidden Fantasy'], creator: ['Lewis Carroll'], subject: ['Fantasy'], date: ['1865'] }],
];

async function seed(repo: ItemRepository): Promise<void> {
  for (const [identifier, mediatype, visibility, metadata] of ITEMS) {
    await repo.ensureItem({ identifier, mediatype, visibility, metadata, createIfAbsent: true });
  }
}

const q = (raw: string, extra: Partial<SearchQuery> = {}): SearchQuery => {
  const p = parseQuery(raw);
  return { rows: 50, ...p, ...extra } as SearchQuery;
};

function matrix(name: string, make: () => Promise<ItemRepository>): void {
  describe(`field queries — ${name}`, () => {
    let repo: ItemRepository;
    beforeEach(async () => {
      repo = await make();
      await seed(repo);
    });

    /** Every path must agree on the matching set. */
    async function everywhere(raw: string): Promise<string[]> {
      const ids = async (query: SearchQuery) =>
        (await repo.search(query)).docs.map((d) => d.identifier).sort();
      const base = await ids(q(raw));
      expect(await ids(q(raw, { sort: { field: 'addeddate', dir: 'desc' } }))).toEqual(base);
      expect(await ids(q(raw, { sort: { field: 'downloads', dir: 'desc' } }))).toEqual(base);
      expect((await repo.search(q(raw))).numFound).toBe(base.length);
      const scraped = await repo.scrape(q(raw), { count: 100 });
      expect(scraped.items.map((d) => d.identifier).sort()).toEqual(base);
      expect(await repo.scrapeCount(q(raw))).toBe(base.length);
      // Facet counts deliberately ignore the media type clause, so compare only without one.
      if (!/mediatype:/.test(raw)) {
        const facetTotal = (await repo.searchFacets(q(raw))).reduce((n, f) => n + f.count, 0);
        expect(facetTotal).toBe(base.length);
      }
      return base;
    }

    it('subject, creator and language match a whole value, ignoring case and outer spaces', async () => {
      expect(await everywhere('subject:"Fantasy"')).toEqual(['alice', 'glass']);
      expect(await everywhere('subject:fantasy')).toEqual(['alice', 'glass']);
      expect(await everywhere('creator:"Lewis Carroll"')).toEqual(['alice', 'glass']);
      expect(await everywhere('creator:(lewis carroll)')).toEqual(['alice', 'glass']);
      expect(await everywhere('language:fra')).toEqual(['song']);
      expect(await everywhere('subject:"Fant"')).toEqual([]);
    });

    it('a subject holding several topics (a; b;) is found and counted by each, as on archive.org', async () => {
      await repo.ensureItem({
        identifier: 'click', mediatype: 'movies', visibility: 'public', createIfAbsent: true,
        metadata: { title: ['BBC Click'], subject: ['BBC Click; tech show;', 'Fantasy;'] },
      });
      expect(await everywhere('subject:"BBC Click"')).toEqual(['click']);
      expect(await everywhere('subject:"tech show"')).toEqual(['click']);
      expect(await everywhere('subject:"BBC Click; tech show;"')).toEqual(['click']);
      expect(await everywhere('subject:"fantasy"')).toEqual(['alice', 'click', 'glass']);
      expect(await everywhere('subject:"Click"')).toEqual([]);
      const subjects = (await repo.searchValueFacets(q('*:*'), ['subject'], 50)).subject!;
      expect(subjects).toContainEqual({ value: 'BBC Click', count: 1 });
      expect(subjects).toContainEqual({ value: 'tech show', count: 1 });
      expect(subjects).toContainEqual({ value: 'Fantasy', count: 2 });
      expect(subjects.some((f) => f.value.includes(';'))).toBe(false);
      const doc = (await repo.search(q('subject:"tech show"'))).docs[0]!;
      expect(doc.subject).toEqual(['BBC Click', 'tech show', 'Fantasy']);
    });

    it('year follows the derived-year rule: year first, then date; implausible values skipped', async () => {
      expect(await everywhere('year:1865')).toEqual(['alice', 'song']);
      expect(await everywhere('year:1871')).toEqual(['glass']);
      expect(await everywhere('year:1999')).toEqual([]); // glass has an explicit year
      expect(await everywhere('year:1895')).toEqual(['time']);
      expect(await everywhere('year:0865')).toEqual([]);
      expect(await everywhere('year:abc')).toEqual([]);
    });

    it('clauses combine with each other, with media type and with free text', async () => {
      expect(await everywhere('subject:"Fantasy" AND year:1865')).toEqual(['alice']);
      expect(await everywhere('creator:"Lewis Carroll" AND mediatype:texts')).toEqual(['alice', 'glass']);
      expect(await everywhere('creator:"Lewis Carroll" AND mediatype:audio')).toEqual([]);
      expect(await everywhere('subject:"Fantasy" AND subject:"Children"')).toEqual(['alice']);
      const text = (await repo.search(q('looking AND subject:"fantasy"'))).docs.map((d) => d.identifier);
      expect(text).toEqual(['glass']);
      const none = (await repo.search(q('wonderland AND year:1871'))).docs;
      expect(none).toEqual([]);
    });

    it('never reveals a private item, whatever the clause', async () => {
      for (const raw of ['subject:"Fantasy"', 'creator:"Lewis Carroll"', 'year:1865']) {
        expect(await everywhere(raw)).not.toContain('hidden');
      }
    });

    it('trims the same characters in both stores, and refuses a pile of clauses', async () => {
      await repo.ensureItem({
        identifier: 'tabbed',
        mediatype: 'texts',
        visibility: 'public',
        metadata: { title: ['Tabbed'], subject: ['\tGothic\n'] },
        createIfAbsent: true,
      });
      expect(await everywhere('subject:Gothic')).toEqual(['tabbed']);
      const many = Array.from({ length: 9 }, (_, i) => `subject:s${i}`).join(' AND ');
      expect(parseQuery(many)).toEqual({ year: 0 });
      expect(await everywhere(many)).toEqual([]);
    });

    it('gives a plain-text description on every search order, only when asked for', async () => {
      await repo.ensureItem({
        identifier: 'described',
        mediatype: 'texts',
        visibility: 'public',
        metadata: {
          title: ['Described'],
          description: ['<p>Tom &amp; Jerry<br>a <b>cartoon</b></p><style>p{}</style>', 'second value'],
        },
        createIfAbsent: true,
      });
      const want = 'Tom & Jerry a cartoon';
      const of = async (query: SearchQuery) =>
        (await repo.search(query)).docs.find((d) => d.identifier === 'described');
      for (const extra of [
        {},
        { sort: { field: 'addeddate', dir: 'desc' } },
        { sort: { field: 'downloads', dir: 'desc' } },
      ] as Partial<SearchQuery>[]) {
        // Browse and word search.
        for (const raw of ['*:*', 'described']) {
          expect((await of(q(raw, { ...extra, withDescription: true })))?.description).toBe(want);
          const without = await of(q(raw, extra));
          expect(without).toBeDefined();
          expect(without).not.toHaveProperty('description');
        }
      }
      // An item with no description carries no key at all.
      const alice = (await repo.search(q('*:*', { withDescription: true }))).docs.find(
        (d) => d.identifier === 'alice',
      );
      expect(alice).toBeDefined();
      expect(alice).not.toHaveProperty('description');
    });

    it('counts values over exactly the items the query matches', async () => {
      const all = await repo.searchValueFacets(q('*:*'), ['year', 'subject', 'creator', 'language', 'collection'], 10);
      expect(all.subject).toEqual([
        { value: 'Children', count: 1 },
        { value: 'Fantasy', count: 1 },
        { value: 'Fantasy art', count: 1 },
        { value: 'Music', count: 1 },
        { value: 'Science fiction', count: 1 },
        { value: 'fantasy', count: 1 },
      ]);
      expect(all.year).toEqual([
        { value: '1865', count: 2 },
        { value: '1871', count: 1 },
        { value: '1895', count: 1 },
      ]);
      expect(all.language).toEqual([{ value: 'eng', count: 3 }, { value: 'fra', count: 1 }]);
      expect(all.collection).toEqual([]);
      // Private items never contribute: only two public items have a creator spelled this way.
      expect(all.creator!.find((c) => c.value === 'Lewis Carroll')?.count).toBe(1);

      const narrowed = await repo.searchValueFacets(q('subject:"fantasy" AND mediatype:texts'), ['year', 'creator'], 10);
      expect(narrowed.year).toEqual([{ value: '1865', count: 1 }, { value: '1871', count: 1 }]);
      expect(narrowed.creator!.map((c) => c.value).sort()).toEqual(['Lewis Carroll', 'lewis carroll']);

      const text = await repo.searchValueFacets(q('fantasy'), ['language'], 10);
      const found = (await repo.search(q('fantasy'))).numFound;
      expect(text.language!.reduce((n, f) => n + f.count, 0)).toBeLessThanOrEqual(found);
      expect((await repo.searchValueFacets(q('*:*'), ['subject'], 2)).subject).toHaveLength(2);
      expect(await repo.searchValueFacets(q('*:*'), [], 10)).toEqual({});

      // A collection id is counted exactly as stored, because it is matched exactly: the counted
      // value, used as a filter, must select the item it was counted from.
      await repo.ensureItem({
        identifier: 'member',
        mediatype: 'texts',
        visibility: 'public',
        metadata: { title: ['Member'], collection: [' spaced '] },
        createIfAbsent: true,
      });
      const coll = (await repo.searchValueFacets(q('*:*'), ['collection'], 10)).collection!;
      expect(coll).toEqual([{ value: ' spaced ', count: 1 }]);
      expect((await repo.search({ rows: 10, collection: [coll[0]!.value] })).docs.map((d) => d.identifier)).toEqual(['member']);
    });

    it('stores a very long value and still finds the item by its collection', async () => {
      // 60,000 characters that do not compress: an ordered index on the value refused this write.
      let long = '';
      for (let i = 0; long.length < 60_000; i += 1) long += ((i * 2654435761) >>> 0).toString(36);
      await repo.ensureItem({
        identifier: 'longread',
        mediatype: 'texts',
        visibility: 'public',
        metadata: { title: ['Long read'], description: [long], collection: ['shelf'] },
        createIfAbsent: true,
      });
      const stored = await repo.getItem('longread');
      expect(stored?.metadata.description?.[0]).toBe(long);
      const found = await repo.search({ rows: 50, ...parseQuery('collection:shelf') } as SearchQuery);
      expect(found.docs.map((d) => d.identifier)).toEqual(['longread']);
    });

    it('treats hostile values as plain text', async () => {
      expect(await everywhere(`subject:"x' OR 1=1 --"`)).toEqual([]);
      expect(await everywhere('creator:"%"')).toEqual([]);
      expect(await everywhere('subject:"_antasy"')).toEqual([]);
    });
  });
}

matrix('in memory', async () => new InMemoryItemRepository());

if (TEST_DB_URL) {
  let prisma: PrismaClient;
  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$connect();
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });
  describe('value counts time limit', () => {
    it('recognises the error a real statement timeout produces, and nothing else', async () => {
      const { Prisma } = await import('@ia-foss/db');
      let caught: unknown;
      try {
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw(Prisma.sql`SELECT set_config('statement_timeout', '20', true)`);
          await tx.$queryRaw(Prisma.sql`SELECT 1 AS ok FROM pg_sleep(1)`);
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      expect(isStatementTimeout(caught)).toBe(true);
      expect(isStatementTimeout(new Error('relation does not exist'))).toBe(false);
      // The limit was local to that transaction: an ordinary query afterwards is unaffected.
      await expect(prisma.$queryRaw(Prisma.sql`SELECT 1 AS ok FROM pg_sleep(0.1)`)).resolves.toEqual([{ ok: 1 }]);
    });
  });

  matrix('database', async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE items.item, items.item_file, items.file_revision, items.metadata_field, ' +
        'items.derive_task, items.takedown, items.quota, items.audit_log RESTART IDENTITY CASCADE;',
    );
    return new PrismaItemRepository(prisma);
  });
}
