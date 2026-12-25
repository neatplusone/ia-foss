import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@ia-foss/db';
import { listItems } from './admin-items';
import { readFilter, type RawParams } from './admin-items-filter';

/**
 * Administration → Items against Postgres: each filter, the filters together, every order, and
 * paging. Gated on `ITEMS_TEST_DATABASE_URL` like the other DB suites (unset ⇒ skipped; a database
 * whose name does not end in `_test` is refused).
 *
 * Run (inside the project's dev container):
 *   ITEMS_TEST_DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items_test" \
 *     pnpm exec vitest run app/lib/admin-items.db.test.ts
 */
const TEST_DB_URL = process.env.ITEMS_TEST_DATABASE_URL;
if (TEST_DB_URL) {
  const name = new URL(TEST_DB_URL).pathname.replace(/^\//, '').replace(/\?.*$/, '');
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to run destructive DB tests against "${name}": the database name must end in _test.`);
  }
}
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb('Administration → Items, in the database', () => {
  let prisma: PrismaClient;
  let alice = '';
  let bob = '';

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await prisma.$connect();
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  type Seed = {
    id: string; title?: string; kind?: 'texts' | 'movies' | 'audio' | 'image' | 'software' | 'data' | 'web' | 'collection';
    by?: string | null; day: string; size?: number; vis?: 'public' | 'unlisted' | 'private'; state?: 'draft' | 'active' | 'darked';
    dark?: boolean; in?: string[];
  };
  async function seed(s: Seed) {
    await prisma.item.create({
      data: {
        identifier: s.id,
        mediatype: s.kind ?? 'data',
        visibility: s.vis ?? 'public',
        state: s.state ?? 'active',
        darkenedAt: s.dark ? new Date() : null,
        itemSize: BigInt(s.size ?? 0),
        createdById: s.by ?? null,
        createdAt: new Date(s.day),
        metadata: {
          create: [
            ...(s.title ? [{ key: 'title', value: s.title, idx: 0 }] : []),
            ...(s.in ?? []).map((value, idx) => ({ key: 'collection', value, idx })),
            // A subject that happens to read like a collection's address must not count as membership.
            { key: 'subject', value: 'the-shelf', idx: 0 },
          ],
        },
      },
    });
  }
  const MB = 1024 * 1024;

  beforeEach(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE auth."user", items.item RESTART IDENTITY CASCADE;');
    alice = (await prisma.user.create({ data: { name: 'Alice', email: 'alice@x.test', emailVerified: true, role: 'uploader' } })).id;
    bob = (await prisma.user.create({ data: { name: '', email: 'bob@x.test', emailVerified: true, role: 'uploader' } })).id;
    await seed({ id: 'the-shelf', title: 'The Shelf', kind: 'collection', by: alice, day: '2026-01-01T12:00:00Z' });
    await seed({ id: 'film-one', title: 'Zebra film', kind: 'movies', by: alice, day: '2026-02-10T00:00:00Z', size: 700 * MB, in: ['the-shelf'] });
    await seed({ id: 'film-two', title: 'apple film', kind: 'movies', by: bob, day: '2026-02-10T23:59:59Z', size: 5 * MB, vis: 'private', in: ['other-shelf', 'the-shelf'] });
    await seed({ id: 'song-one', title: 'Mango song', kind: 'audio', by: bob, day: '2026-02-11T00:00:00Z', size: 40 * MB, vis: 'unlisted' });
    await seed({ id: 'book-100%', kind: 'texts', by: null, day: '2026-03-01T08:00:00Z', size: 2 * MB });
    await seed({ id: 'book_gone', title: 'Banned book', kind: 'texts', by: alice, day: '2026-03-02T08:00:00Z', size: 1 * MB, dark: true });
    await seed({ id: 'book-draft', title: 'Coming book', kind: 'texts', by: alice, day: '2026-03-03T08:00:00Z', state: 'draft', vis: 'private' });
  });

  const list = async (sp: RawParams, uploader = '') => {
    const { filter, ignored } = readFilter(sp, uploader);
    expect(ignored).toEqual([]);
    const res = await listItems(filter, prisma);
    return { ids: res.rows.map((r) => r.identifier), total: res.total, page: res.page, rows: res.rows };
  };

  it('shows everything, newest first', async () => {
    const all = await list({});
    expect(all.ids).toEqual(['book-draft', 'book_gone', 'book-100%', 'song-one', 'film-two', 'film-one', 'the-shelf']);
    expect(all.total).toBe(7);
    const row = all.rows.find((r) => r.identifier === 'film-two')!;
    expect(row).toMatchObject({ title: 'apple film', kind: 'Video', size: '5.0 MB', added: '2026-02-10', note: 'Private', ownerId: bob, ownerEmail: 'bob@x.test', collections: ['other-shelf', 'the-shelf'] });
    expect(all.rows.find((r) => r.identifier === 'book_gone')!.note).toBe('Unavailable');
    expect(all.rows.find((r) => r.identifier === 'book-draft')!.note).toBe('Private, Draft');
  });

  it('filters by kind', async () => {
    expect((await list({ kind: 'movies' })).ids).toEqual(['film-two', 'film-one']);
    expect((await list({ kind: 'collection' })).ids).toEqual(['the-shelf']);
    expect((await list({ kind: 'software' })).total).toBe(0);
  });

  it('filters by collection, on the collection field only', async () => {
    expect((await list({ collection: 'the-shelf' })).ids).toEqual(['film-two', 'film-one']);
    expect((await list({ collection: 'other-shelf' })).ids).toEqual(['film-two']);
    expect((await list({ collection: 'no-such-shelf' })).total).toBe(0);
  });

  it('filters by who uploaded, including nobody', async () => {
    expect((await list({}, bob)).ids).toEqual(['song-one', 'film-two']);
    expect((await list({}, 'none')).ids).toEqual(['book-100%']);
    expect((await list({}, 'no-such-account')).total).toBe(0);
  });

  it('filters by the day added (UTC), both ends included', async () => {
    expect((await list({ from: '2026-02-10', to: '2026-02-10' })).ids).toEqual(['film-two', 'film-one']);
    expect((await list({ from: '2026-02-11' })).ids).toEqual(['book-draft', 'book_gone', 'book-100%', 'song-one']);
    expect((await list({ to: '2026-02-10' })).ids).toEqual(['film-two', 'film-one', 'the-shelf']);
    expect((await list({ from: '2026-03-01', to: '2026-02-01' })).total).toBe(0);
  });

  it('filters by who can see it, and by state', async () => {
    expect((await list({ vis: 'private' })).ids).toEqual(['book-draft', 'film-two']);
    expect((await list({ vis: 'unlisted' })).ids).toEqual(['song-one']);
    expect((await list({ state: 'unavailable' })).ids).toEqual(['book_gone']);
    expect((await list({ state: 'draft' })).ids).toEqual(['book-draft']);
    expect((await list({ state: 'live' })).total).toBe(5);
  });

  it('filters by size', async () => {
    expect((await list({ min: '40' })).ids).toEqual(['song-one', 'film-one']);
    expect((await list({ min: '1.5', max: '40' })).ids).toEqual(['book-100%', 'song-one', 'film-two']);
    expect((await list({ max: '0' })).ids).toEqual(['book-draft', 'the-shelf']);
  });

  it('finds text in titles and addresses, whatever the case, with nothing read as a wildcard', async () => {
    expect((await list({ q: 'FILM' })).ids).toEqual(['film-two', 'film-one']);
    expect((await list({ q: 'shelf' })).ids).toEqual(['the-shelf']);
    expect((await list({ q: '100%' })).ids).toEqual(['book-100%']);
    expect((await list({ q: '%' })).ids).toEqual(['book-100%']);
    expect((await list({ q: '_' })).ids).toEqual(['book_gone']);
    expect((await list({ q: `'; DROP TABLE items.item; --` })).total).toBe(0);
    expect((await list({})).total).toBe(7);
  });

  it('combines filters', async () => {
    expect((await list({ kind: 'movies', collection: 'the-shelf', vis: 'private', from: '2026-02-01', max: '10', q: 'apple' }, bob)).ids).toEqual(['film-two']);
    expect((await list({ kind: 'movies', collection: 'the-shelf', vis: 'private' }, alice)).total).toBe(0);
    expect((await list({ kind: 'texts', state: 'live' })).ids).toEqual(['book-100%']);
  });

  it('orders by each column, both ways', async () => {
    expect((await list({ sort: 'size', dir: 'asc' })).ids.slice(2)).toEqual(['book_gone', 'book-100%', 'film-two', 'song-one', 'film-one']);
    expect((await list({ sort: 'size' })).ids.slice(0, 3)).toEqual(['film-one', 'song-one', 'film-two']);
    expect((await list({ sort: 'added', dir: 'asc' })).ids).toEqual(['the-shelf', 'film-one', 'film-two', 'song-one', 'book-100%', 'book_gone', 'book-draft']);
    // Titles ignore case; an item without a title is placed by its address.
    expect((await list({ sort: 'title' })).ids).toEqual(['film-two', 'book_gone', 'book-100%', 'book-draft', 'song-one', 'the-shelf', 'film-one']);
    expect((await list({ sort: 'title', dir: 'desc' })).ids[0]).toBe('film-one');
    // Alice by name, Bob (no name) by email; no account comes last either way.
    const byUploader = (await list({ sort: 'uploader' })).rows.map((r) => r.ownerEmail);
    expect(byUploader).toEqual(['alice@x.test', 'alice@x.test', 'alice@x.test', 'alice@x.test', 'bob@x.test', 'bob@x.test', '']);
    expect((await list({ sort: 'uploader', dir: 'desc' })).rows.map((r) => r.ownerEmail)).toEqual(['bob@x.test', 'bob@x.test', 'alice@x.test', 'alice@x.test', 'alice@x.test', 'alice@x.test', '']);
    // By the name shown: Audio, Collection, Texts, Video.
    expect((await list({ sort: 'kind' })).rows.map((r) => r.kind)).toEqual(['Audio', 'Collection', 'Texts', 'Texts', 'Texts', 'Video', 'Video']);
  });

  it('pages through a filtered, ordered list without losing or repeating anything', async () => {
    for (let n = 0; n < 120; n += 1) {
      await seed({ id: `bulk-${String(n).padStart(3, '0')}`, kind: 'image', by: n % 2 ? alice : bob, day: '2026-04-01T00:00:00Z', size: (n % 7) * MB });
    }
    const seen: string[] = [];
    for (let page = 0; page < 3; page += 1) {
      const res = await list({ kind: 'image', sort: 'size', dir: 'asc', page: String(page) });
      expect(res.total).toBe(120);
      seen.push(...res.ids);
    }
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
    const sizes = (await list({ kind: 'image', sort: 'size', dir: 'asc', per: '200' })).rows.map((r) => r.bytes);
    expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
    // A page past the end shows the last page.
    const past = await list({ kind: 'image', page: '99' });
    expect(past.page).toBe(2);
    expect(past.ids).toHaveLength(20);
    expect((await list({ kind: 'software', page: '5' })).ids).toEqual([]);
  });
});
