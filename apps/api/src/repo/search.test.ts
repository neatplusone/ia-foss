import { describe, expect, it } from 'vitest';

import { parseFields, parseQuery, parseSort, parseStart } from '../routes/search.js';
import { InMemoryItemRepository } from './memory.js';

/**
 * Sort semantics (CONTRACT §6) exercised against the in-memory repo — deterministic, no DB.
 * The Prisma path mirrors this ordering in `db.test.ts` (gated on ITEMS_TEST_DATABASE_URL).
 */
async function seed() {
  const repo = new InMemoryItemRepository();
  // downloads + an explicit createdAt (ensureItem returns the stored ref, so we can set the date
  // deterministically rather than racing wall-clock resolution).
  const rows: [string, number, string][] = [
    ['item-a', 5, '2026-01-01T00:00:00Z'],
    ['item-b', 100, '2026-02-01T00:00:00Z'],
    ['item-c', 20, '2026-03-01T00:00:00Z'],
    ['item-d', Number.NaN, '2026-04-01T00:00:00Z'], // no downloads metadata
  ];
  for (const [id, downloads, created] of rows) {
    const metadata = Number.isFinite(downloads)
      ? { downloads: [String(downloads)] }
      : {};
    const item = await repo.ensureItem({
      identifier: id,
      mediatype: 'texts',
      visibility: 'public',
      metadata,
      createIfAbsent: true,
    });
    item!.createdAt = new Date(created);
  }
  return repo;
}

const ids = (docs: { identifier: string }[]) => docs.map((d) => d.identifier);

/** Facet counts keyed by mediatype for terse assertions. */
function facetMap(rows: { mediatype: string; count: number }[]): Record<string, number> {
  return Object.fromEntries(rows.map((r) => [r.mediatype, r.count]));
}

describe('repository searchFacets (mediatype counts)', () => {
  async function seedMixed() {
    const repo = new InMemoryItemRepository();
    const rows: [string, string, 'public' | 'private', Record<string, string[]>][] = [
      ['t1', 'texts', 'public', { title: ['Alpha'] }],
      ['t2', 'texts', 'public', { title: ['Beta'], collection: ['lib'] }],
      ['a1', 'audio', 'public', { title: ['Song'], collection: ['lib'] }],
      ['i1', 'image', 'public', { title: ['Photo'] }],
      ['secret', 'texts', 'private', { title: ['Hidden'] }], // never counted (authz)
    ];
    for (const [id, mt, vis, metadata] of rows) {
      const item = await repo.ensureItem({
        identifier: id,
        mediatype: mt,
        visibility: vis,
        metadata,
        createIfAbsent: true,
      });
      if (id === 'i1') item!.createdById = 'user-x';
    }
    return repo;
  }

  it('counts public+active items per mediatype and excludes private', async () => {
    const repo = await seedMixed();
    expect(facetMap(await repo.searchFacets({ rows: 0 }))).toEqual({ texts: 2, audio: 1, image: 1 });
  });

  it('ignores the mediatype clause (so the rail can show every type)', async () => {
    const repo = await seedMixed();
    // Even when searching within audio, the facet still reports all types.
    expect(facetMap(await repo.searchFacets({ rows: 0, mediatype: 'audio' }))).toEqual({
      texts: 2,
      audio: 1,
      image: 1,
    });
  });

  it('honors the collection filter', async () => {
    const repo = await seedMixed();
    expect(facetMap(await repo.searchFacets({ rows: 0, collection: ['lib'] }))).toEqual({
      texts: 1,
      audio: 1,
    });
  });

  it('honors the uploader filter', async () => {
    const repo = await seedMixed();
    expect(facetMap(await repo.searchFacets({ rows: 0, uploader: 'user-x' }))).toEqual({ image: 1 });
  });

  it('honors the free-text filter', async () => {
    const repo = await seedMixed();
    expect(facetMap(await repo.searchFacets({ rows: 0, text: 'alpha' }))).toEqual({ texts: 1 });
  });
});

describe('repository search sort (CONTRACT §6)', () => {
  it('sort=-downloads ranks highest download count first (missing ⇒ 0)', async () => {
    const repo = await seed();
    const res = await repo.search({ rows: 50, sort: { field: 'downloads', dir: 'desc' } });
    expect(ids(res.docs)).toEqual(['item-b', 'item-c', 'item-a', 'item-d']);
  });

  it('sort=downloads (asc) is the reverse, missing-as-0 first', async () => {
    const repo = await seed();
    const res = await repo.search({ rows: 50, sort: { field: 'downloads', dir: 'asc' } });
    expect(ids(res.docs)).toEqual(['item-d', 'item-a', 'item-c', 'item-b']);
  });

  it('sort=-addeddate ranks newest createdAt first', async () => {
    const repo = await seed();
    const res = await repo.search({ rows: 50, sort: { field: 'addeddate', dir: 'desc' } });
    expect(ids(res.docs)).toEqual(['item-d', 'item-c', 'item-b', 'item-a']);
  });

  it('sort=addeddate (asc) ranks oldest first', async () => {
    const repo = await seed();
    const res = await repo.search({ rows: 50, sort: { field: 'addeddate', dir: 'asc' } });
    expect(ids(res.docs)).toEqual(['item-a', 'item-b', 'item-c', 'item-d']);
  });

  it('sort=-downloads ranks a live-column-only item above a lower metadata item (STATS-05)', async () => {
    // The sort key must be the SAME merged value the doc displays: metadata when present, else the
    // live `downloadCount` column. A fresh item with 100 live downloads and NO metadata must outrank
    // an item whose imported metadata says 50.
    const repo = new InMemoryItemRepository();
    await repo.ensureItem({ identifier: 'with-meta', mediatype: 'texts', visibility: 'public', metadata: { downloads: ['50'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'live-only', mediatype: 'texts', visibility: 'public', createIfAbsent: true });
    await repo.putFileRevision({ identifier: 'live-only', filename: 'f.bin', sha256: 's', md5: 'm', sha1: 'h', size: 1n });
    for (let i = 0; i < 100; i++) await repo.recordDownload('live-only', 'f.bin');

    const top = await repo.search({ rows: 1, sort: { field: 'downloads', dir: 'desc' } });
    expect(ids(top.docs)).toEqual(['live-only']);
    expect(top.docs[0]!.downloads).toBe(100); // ranked by exactly what it displays
  });

  it('non-digit metadata (1e3) is rejected — display and sort BOTH fall back to the live column (REINSPECT-03)', async () => {
    const repo = new InMemoryItemRepository();
    // `1e3` is Number()-parseable (1000) but NOT digits-only ⇒ invalid per the single policy, so it
    // must fall back to the live column (0), for the displayed value AND the sort key alike.
    await repo.ensureItem({ identifier: 'bad-meta', mediatype: 'texts', visibility: 'public', metadata: { downloads: ['1e3'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'good-meta', mediatype: 'texts', visibility: 'public', metadata: { downloads: ['500'] }, createIfAbsent: true });
    const res = await repo.search({ rows: 50, sort: { field: 'downloads', dir: 'desc' } });
    const bad = res.docs.find((d) => d.identifier === 'bad-meta')!;
    expect(bad.downloads).toBe(0); // NOT 1000
    // good-meta (500) outranks bad-meta (0) — the sort used the same value it displays.
    expect(ids(res.docs)).toEqual(['good-meta', 'bad-meta']);
  });

  it('a multivalue downloads picks the FIRST authored value for BOTH display and sort (REINSPECT-03)', async () => {
    const repo = new InMemoryItemRepository();
    // First authored value (10) wins — NOT the max (999). The item must therefore rank BELOW a 50.
    await repo.ensureItem({ identifier: 'multi', mediatype: 'texts', visibility: 'public', metadata: { downloads: ['10', '999'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'fifty', mediatype: 'texts', visibility: 'public', metadata: { downloads: ['50'] }, createIfAbsent: true });
    const res = await repo.search({ rows: 50, sort: { field: 'downloads', dir: 'desc' } });
    expect(res.docs.find((d) => d.identifier === 'multi')!.downloads).toBe(10);
    expect(ids(res.docs)).toEqual(['fifty', 'multi']); // 50 > 10 (first value), not 999 (max)
  });

  it('no sort ⇒ identifier order; the rows limit applies AFTER the sort (global top-N)', async () => {
    const repo = await seed();
    expect(ids((await repo.search({ rows: 50 })).docs)).toEqual([
      'item-a',
      'item-b',
      'item-c',
      'item-d',
    ]);
    // Top-2 by downloads must be the global top 2, not the first 2 rows reordered.
    const top2 = await repo.search({ rows: 2, sort: { field: 'downloads', dir: 'desc' } });
    expect(ids(top2.docs)).toEqual(['item-b', 'item-c']);
    expect(top2.numFound).toBe(4);
  });
});

describe('repository search start offset (advancedsearch pagination, CONTRACT §6)', () => {
  it('start offsets into the ordered set AFTER the sort; numFound stays the full count', async () => {
    const repo = await seed();
    // Ordered by downloads desc: [item-b, item-c, item-a, item-d]. start=1 rows=2 ⇒ the 2nd window.
    const res = await repo.search({ rows: 2, start: 1, sort: { field: 'downloads', dir: 'desc' } });
    expect(ids(res.docs)).toEqual(['item-c', 'item-a']);
    expect(res.numFound).toBe(4);
  });

  it('start with default (identifier) order pages deterministically', async () => {
    const repo = await seed();
    const res = await repo.search({ rows: 1, start: 2 });
    expect(ids(res.docs)).toEqual(['item-c']); // [a,b,c,d][2]
    expect(res.numFound).toBe(4);
  });

  it('start past the end yields an empty page, numFound unchanged', async () => {
    const repo = await seed();
    const res = await repo.search({ rows: 50, start: 99 });
    expect(res.docs).toHaveLength(0);
    expect(res.numFound).toBe(4);
  });

  it('start=0 (or omitted) is the first page', async () => {
    const repo = await seed();
    const zero = await repo.search({ rows: 2, start: 0 });
    const omitted = await repo.search({ rows: 2 });
    expect(ids(zero.docs)).toEqual(ids(omitted.docs));
    expect(ids(zero.docs)).toEqual(['item-a', 'item-b']);
  });
});

describe('parseStart (IA start/page offset)', () => {
  it('parses a valid start', () => {
    expect(parseStart('25', undefined, 10)).toBe(25);
  });

  it('start wins over page when both are present (Solr behaviour)', () => {
    expect(parseStart('5', '10', 10)).toBe(5);
  });

  it('page is 1-based: page=N ⇒ (N-1)*rows', () => {
    expect(parseStart(undefined, '3', 20)).toBe(40);
    expect(parseStart(undefined, '1', 20)).toBe(0);
  });

  it('garbage / negative / zero start ⇒ 0', () => {
    expect(parseStart('abc', undefined, 10)).toBe(0);
    expect(parseStart('-5', undefined, 10)).toBe(0);
    expect(parseStart('0', undefined, 10)).toBe(0);
    expect(parseStart(undefined, undefined, 10)).toBe(0);
  });

  it('caps a hostile start/page at MAX_START (no unbounded deep scan)', () => {
    expect(parseStart('999999999', undefined, 10)).toBe(100_000);
    expect(parseStart(undefined, '999999999', 10)).toBe(100_000);
  });
});

describe('parseFields (IA/Solr fl[] field selection)', () => {
  it('absent ⇒ null (default doc shape)', () => {
    expect(parseFields(undefined, undefined)).toBeNull();
  });

  it('fl[] repeated params select fields in order, deduped', () => {
    expect(parseFields(['identifier', 'title', 'identifier'], undefined)).toEqual([
      'identifier',
      'title',
    ]);
  });

  it('fl comma-separated selects fields', () => {
    expect(parseFields(undefined, 'identifier,downloads')).toEqual(['identifier', 'downloads']);
  });

  it('fl[] and fl merge (bracket first), still deduped', () => {
    expect(parseFields('mediatype', 'mediatype,views')).toEqual(['mediatype', 'views']);
  });

  it('unknown fields are dropped (never widens disclosure)', () => {
    // `creatorprivate`/`emails`/`*` are not projectable — only the known subset survives.
    expect(parseFields(['identifier', 'creatorprivate', '*'], undefined)).toEqual(['identifier']);
  });

  it('all-unknown ⇒ null (falls back to the default doc, not an empty doc)', () => {
    expect(parseFields('nope,alsonope', undefined)).toBeNull();
  });

  it('accepts the facet projection fields (subject/creator/collection/language/year)', () => {
    expect(parseFields('subject,creator,collection,language,year', undefined)).toEqual([
      'subject',
      'creator',
      'collection',
      'language',
      'year',
    ]);
  });

  it('accepts addeddate (the archived-date scalar) in the fl[] whitelist', () => {
    expect(parseFields('identifier,addeddate', undefined)).toEqual(['identifier', 'addeddate']);
  });
});

describe('search docs carry facet fields (profile Filters rail projection, CONTRACT §6)', () => {
  async function seedFaceted() {
    const repo = new InMemoryItemRepository();
    await repo.ensureItem({
      identifier: 'book',
      mediatype: 'texts',
      visibility: 'public',
      createdById: 'user-ada',
      metadata: {
        title: ['The Time Machine'],
        creator: ['H. G. Wells'],
        subject: ['science fiction', 'time travel'],
        collection: ['texts'],
        language: ['eng'],
        date: ['1895'],
      },
      createIfAbsent: true,
    });
    await repo.ensureItem({
      identifier: 'plain',
      mediatype: 'image',
      visibility: 'public',
      createdById: 'user-ada',
      metadata: { title: ['No Facets'], publicdate: ['2026-11-12 00:00:00'] },
      createIfAbsent: true,
    });
    return repo;
  }

  it('projects multivalued subject/creator/collection/language + a derived year onto search docs', async () => {
    const repo = await seedFaceted();
    const book = (await repo.search({ rows: 50, uploader: 'user-ada' })).docs.find(
      (d) => d.identifier === 'book',
    )!;
    expect(book.subject).toEqual(['science fiction', 'time travel']);
    expect(book.creator).toEqual(['H. G. Wells']);
    expect(book.collection).toEqual(['texts']);
    expect(book.language).toEqual(['eng']);
    expect(book.year).toBe(1895); // derived from `date`
  });

  it('omits absent facet keys and derives year from publicdate when year/date are absent', async () => {
    const repo = await seedFaceted();
    const plain = (await repo.search({ rows: 50, uploader: 'user-ada' })).docs.find(
      (d) => d.identifier === 'plain',
    )!;
    expect(plain.subject).toBeUndefined();
    expect(plain.creator).toBeUndefined();
    expect(plain.collection).toBeUndefined();
    expect(plain.language).toBeUndefined();
    expect(plain.year).toBe(2026); // derived from publicdate
  });

  it('year prefers `year` metadata, then date, then publicdate', async () => {
    const repo = new InMemoryItemRepository();
    await repo.ensureItem({
      identifier: 'y',
      mediatype: 'texts',
      visibility: 'public',
      metadata: { year: ['2001'], date: ['1999-01-01'], publicdate: ['2026-01-01'] },
      createIfAbsent: true,
    });
    const res = await repo.search({ rows: 50 });
    expect(res.docs.find((d) => d.identifier === 'y')!.year).toBe(2001);
  });

  it('listOwnedItems carries the same facet fields (owner grid facets identically)', async () => {
    const repo = await seedFaceted();
    const book = (await repo.listOwnedItems('user-ada')).find((d) => d.identifier === 'book')!;
    expect(book.subject).toEqual(['science fiction', 'time travel']);
    expect(book.creator).toEqual(['H. G. Wells']);
    expect(book.year).toBe(1895);
    expect(book.visibility).toBe('public'); // the owner-only field still rides along
  });

  it('projects the archived date (addeddate): publicdate wins, else the creation time', async () => {
    const repo = await seedFaceted();
    const docs = (await repo.search({ rows: 50, uploader: 'user-ada' })).docs;
    // `plain` has a publicdate → addeddate is exactly that value.
    const plain = docs.find((d) => d.identifier === 'plain')!;
    expect(plain.addeddate).toBe('2026-11-12 00:00:00');
    // `book` has no addeddate/publicdate → falls back to the item's ISO creation time.
    const book = docs.find((d) => d.identifier === 'book')!;
    expect(typeof book.addeddate).toBe('string');
    expect(book.addeddate).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // The owner feed carries it too (same rule).
    const owned = (await repo.listOwnedItems('user-ada')).find((d) => d.identifier === 'plain')!;
    expect(owned.addeddate).toBe('2026-11-12 00:00:00');
  });
});

describe('repository search collection:<id> filter (CONTRACT §6.1)', () => {
  // A collection item + three items, two of which are members of `demo-library`; one member is
  // an image, the other texts. The collection item itself is NOT a member of itself.
  async function seedCollection() {
    const repo = new InMemoryItemRepository();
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
    return repo;
  }

  it('returns only members (value or array membership), not the collection item itself', async () => {
    const repo = await seedCollection();
    const res = await repo.search({ rows: 50, collection: ['demo-library'] });
    expect(ids(res.docs)).toEqual(['member-image', 'member-text']);
    expect(res.numFound).toBe(2);
  });

  it('combines collection: with mediatype:', async () => {
    const repo = await seedCollection();
    const res = await repo.search({ rows: 50, collection: ['demo-library'], mediatype: 'image' });
    expect(ids(res.docs)).toEqual(['member-image']);
  });

  it('ANDs repeated collection clauses — a member of EVERY id, not just the last', async () => {
    const repo = await seedCollection();
    // member-image ∈ {demo-library, other-coll}; member-text ∈ {demo-library} only.
    const res = await repo.search({ rows: 50, collection: ['demo-library', 'other-coll'] });
    expect(ids(res.docs)).toEqual(['member-image']);
    expect(res.numFound).toBe(1);
  });

  it('a non-member collection id matches nothing', async () => {
    const repo = await seedCollection();
    const res = await repo.search({ rows: 50, collection: ['no-such-collection'] });
    expect(res.numFound).toBe(0);
  });
});

describe('repository search uploader:<id> filter + engagement doc fields (CONTRACT §6)', () => {
  async function seedUploads() {
    const repo = new InMemoryItemRepository();
    await repo.ensureItem({
      identifier: 'ada-1',
      mediatype: 'texts',
      visibility: 'public',
      createdById: 'user-ada',
      metadata: { title: ['Ada One'] },
      createIfAbsent: true,
    });
    await repo.ensureItem({
      identifier: 'ada-2',
      mediatype: 'image',
      visibility: 'public',
      createdById: 'user-ada',
      metadata: { title: ['Ada Two'] },
      createIfAbsent: true,
    });
    await repo.ensureItem({
      identifier: 'bob-1',
      mediatype: 'texts',
      visibility: 'public',
      createdById: 'user-bob',
      metadata: { title: ['Bob One'] },
      createIfAbsent: true,
    });
    return repo;
  }

  it('uploader:<id> returns only that user uploads', async () => {
    const repo = await seedUploads();
    const res = await repo.search({ rows: 50, uploader: 'user-ada' });
    expect(ids(res.docs).sort()).toEqual(['ada-1', 'ada-2']);
    expect(res.numFound).toBe(2);
  });

  it('uploader:<id> combines with mediatype:', async () => {
    const repo = await seedUploads();
    const res = await repo.search({ rows: 50, uploader: 'user-ada', mediatype: 'image' });
    expect(ids(res.docs)).toEqual(['ada-2']);
  });

  it('search docs carry views/favorites and a merged downloads count', async () => {
    const repo = await seedUploads();
    await repo.incrementViewCount('ada-1');
    await repo.incrementViewCount('ada-1');
    await repo.putFileRevision({
      identifier: 'ada-1',
      filename: 'f.bin',
      sha256: 's',
      md5: 'm',
      sha1: 'h',
      size: 3n,
    });
    await repo.recordDownload('ada-1', 'f.bin');
    (await repo.getItem('ada-1'))!.favoriteCount = 4;

    const res = await repo.search({ rows: 50, uploader: 'user-ada' });
    const ada1 = res.docs.find((d) => d.identifier === 'ada-1')!;
    expect(ada1.views).toBe(2);
    expect(ada1.favorites).toBe(4);
    // No imported `downloads` metadata ⇒ the live column (1) surfaces.
    expect(ada1.downloads).toBe(1);
  });

  it('imported `downloads` metadata still wins over the live column for the doc', async () => {
    const repo = new InMemoryItemRepository();
    await repo.ensureItem({
      identifier: 'imported',
      mediatype: 'texts',
      visibility: 'public',
      metadata: { title: ['Imported'], downloads: ['42'] },
      createIfAbsent: true,
    });
    const res = await repo.search({ rows: 50 });
    expect(res.docs.find((d) => d.identifier === 'imported')!.downloads).toBe(42);
  });
});

describe('parseQuery (collection: field filter)', () => {
  it('recognizes collection:<id>', () => {
    expect(parseQuery('collection:demo-library')).toEqual({ collection: ['demo-library'] });
  });

  it('combines collection: with mediatype: and free text', () => {
    expect(parseQuery('collection:demo-library AND mediatype:image')).toEqual({
      collection: ['demo-library'],
      mediatype: 'image',
    });
    expect(parseQuery('(dogs) AND collection:demo-library')).toEqual({
      collection: ['demo-library'],
      text: 'dogs',
    });
  });

  it('keeps ALL repeated collection clauses (ANDed), not just the last, and dedupes', () => {
    expect(parseQuery('collection:alpha AND collection:beta')).toEqual({
      collection: ['alpha', 'beta'],
    });
    expect(parseQuery('collection:alpha AND collection:alpha')).toEqual({
      collection: ['alpha'],
    });
  });

  it('recognizes uploader:<userId> and combines it with other clauses', () => {
    expect(parseQuery('uploader:user-ada')).toEqual({ uploader: 'user-ada' });
    expect(parseQuery('uploader:user-ada AND mediatype:image')).toEqual({
      uploader: 'user-ada',
      mediatype: 'image',
    });
    expect(parseQuery('(photos) AND uploader:user-ada')).toEqual({
      uploader: 'user-ada',
      text: 'photos',
    });
  });
});

describe('parseSort (IA sort syntax)', () => {
  it('maps -field to desc and bare/+field to asc', () => {
    expect(parseSort('-downloads')).toEqual({ field: 'downloads', dir: 'desc' });
    expect(parseSort('downloads')).toEqual({ field: 'downloads', dir: 'asc' });
    expect(parseSort('+downloads')).toEqual({ field: 'downloads', dir: 'asc' });
  });

  it('aliases publicdate/addeddate/createdate to the creation-time field', () => {
    expect(parseSort('-publicdate')).toEqual({ field: 'addeddate', dir: 'desc' });
    expect(parseSort('addeddate')).toEqual({ field: 'addeddate', dir: 'asc' });
    expect(parseSort('createdate')).toEqual({ field: 'addeddate', dir: 'asc' });
  });

  it('accepts the spaced "field asc|desc" form (a + in the URL arrives as a space)', () => {
    expect(parseSort('downloads desc')).toEqual({ field: 'downloads', dir: 'desc' });
    expect(parseSort('publicdate asc')).toEqual({ field: 'addeddate', dir: 'asc' });
  });

  it('returns undefined for unknown fields and empties (repo keeps its default order)', () => {
    expect(parseSort('-week')).toBeUndefined();
    expect(parseSort('titleSorter')).toBeUndefined();
    expect(parseSort('')).toBeUndefined();
    expect(parseSort(undefined)).toBeUndefined();
  });
});
