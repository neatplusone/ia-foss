import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@ia-foss/db';
import { PrismaItemRepository } from './prisma.js';
import { InMemoryItemRepository } from './memory.js';
import { BadCursorError, type ScrapeResult, type SearchQuery } from './types.js';

/**
 * DB-verified `scrape`, against a real Postgres, proving the Prisma path pages a set IDENTICALLY to
 * the in-memory double (`scrape.test.ts`): same identifier-ASC keyset order, same per-page totals,
 * same public+active authz filter (unlisted/private/draft/darkened never returned or counted), and
 * byte-interchangeable cursors. The keyset uses `COLLATE "C"` so Postgres byte order equals the
 * in-memory repo's code-unit order over the ASCII identifier charset (CONTRACT §6.1).
 *
 * Gated on `ITEMS_TEST_DATABASE_URL` (unset ⇒ skip); a hard guard refuses any DB not ending in
 * `_test`. Run (inside the project's dev container):
 *   ITEMS_TEST_DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items_test" \
 *     pnpm exec vitest run src/repo/scrape.db.test.ts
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

const q = (over: Partial<SearchQuery> = {}): SearchQuery => ({ rows: 0, ...over });

/** Walk every scrape page to exhaustion against a repo; return ordered ids, page count, per-page totals. */
async function drain(
  repo: PrismaItemRepository | InMemoryItemRepository,
  query: SearchQuery,
  count: number,
): Promise<{ ids: string[]; pages: number; totals: number[] }> {
  const ids: string[] = [];
  const totals: number[] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const page: ScrapeResult = await repo.scrape(
      query,
      cursor !== undefined ? { count, cursor } : { count },
    );
    pages += 1;
    totals.push(page.total);
    for (const d of page.items) ids.push(d.identifier);
    if (page.nextCursor === undefined) break;
    cursor = page.nextCursor;
    if (pages > 100) throw new Error('scrape paging did not terminate');
  }
  return { ids, pages, totals };
}

describeDb('PrismaItemRepository.scrape (parity with the in-memory repo)', () => {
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
      'TRUNCATE auth."user", items.item, items.item_file, items.file_revision, ' +
        'items.metadata_field RESTART IDENTITY CASCADE;',
    );
  });

  async function seedUser(email: string): Promise<string> {
    const user = await prisma.user.create({
      data: { name: email.split('@')[0]!, email, role: 'uploader' },
    });
    return user.id;
  }

  async function seedItem(opts: {
    identifier: string;
    ownerId?: string;
    visibility?: 'public' | 'unlisted' | 'private';
    state?: 'draft' | 'active' | 'darked';
    darkenedAt?: Date | null;
    mediatype?: string;
    title?: string;
    downloads?: string;
    viewCount?: number;
    favoriteCount?: number;
    collection?: string;
  }): Promise<void> {
    const meta: { key: string; value: string; idx: number }[] = [
      { key: 'title', value: opts.title ?? `Title ${opts.identifier}`, idx: 0 },
    ];
    if (opts.downloads !== undefined)
      meta.push({ key: 'downloads', value: opts.downloads, idx: 0 });
    if (opts.collection !== undefined)
      meta.push({ key: 'collection', value: opts.collection, idx: 0 });
    await prisma.item.create({
      data: {
        identifier: opts.identifier,
        mediatype: (opts.mediatype ?? 'texts') as never,
        visibility: opts.visibility ?? 'public',
        state: opts.state ?? 'active',
        darkenedAt: opts.darkenedAt ?? null,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        viewCount: opts.viewCount ?? 0,
        favoriteCount: opts.favoriteCount ?? 0,
        downloadCount: 0,
        ...(opts.ownerId ? { createdById: opts.ownerId } : {}),
        metadata: { create: meta },
      },
    });
  }

  async function seedPublic(n: number): Promise<void> {
    for (let i = 0; i < n; i++) {
      await seedItem({ identifier: `item-${String(i).padStart(3, '0')}`, visibility: 'public' });
    }
  }

  it('delivers every match once, in identifier order, total constant across pages', async () => {
    await seedPublic(5);
    const { ids, pages, totals } = await drain(repo, q(), 2);
    expect(pages).toBe(3);
    expect(ids).toEqual(['item-000', 'item-001', 'item-002', 'item-003', 'item-004']);
    expect(new Set(ids).size).toBe(5);
    expect(totals).toEqual([5, 5, 5]);
  });

  it('omits the cursor on the last page (and on an exact-fit final page)', async () => {
    await seedPublic(4);
    const p1 = await repo.scrape(q(), { count: 2 });
    expect(p1.items.map((d) => d.identifier)).toEqual(['item-000', 'item-001']);
    expect(p1.nextCursor).toBeTypeOf('string');
    const p2 = await repo.scrape(q(), { count: 2, cursor: p1.nextCursor! });
    expect(p2.items.map((d) => d.identifier)).toEqual(['item-002', 'item-003']);
    expect(p2.nextCursor).toBeUndefined();
  });

  it('throws BadCursorError on a malformed cursor', async () => {
    await seedPublic(3);
    await expect(repo.scrape(q(), { count: 100, cursor: '!!!nope!!!' })).rejects.toBeInstanceOf(
      BadCursorError,
    );
  });

  // A `v1:\0` payload (base64url `djE6AA`) must be rejected as BadCursorError BEFORE it is
  // bound into the keyset SQL — Postgres text cannot hold a NUL, so without the id-grammar check this
  // raised a DB error that surfaced as a 500 oracle instead of a clean 400.
  it('throws BadCursorError (never a Postgres error) on a NUL-byte cursor payload', async () => {
    await seedPublic(3);
    const nul = Buffer.from('v1:\u0000', 'utf8').toString('base64url');
    await expect(repo.scrape(q(), { count: 100, cursor: nul })).rejects.toBeInstanceOf(
      BadCursorError,
    );
  });

  it('excludes unlisted/private/draft/darkened from items AND total (authz parity)', async () => {
    const owner = await seedUser('owner@ex.test');
    await seedItem({ identifier: 'a-pub', visibility: 'public' });
    await seedItem({ identifier: 'b-unlisted', visibility: 'unlisted', ownerId: owner });
    await seedItem({ identifier: 'c-private', visibility: 'private', ownerId: owner });
    await seedItem({ identifier: 'd-draft', visibility: 'public', state: 'draft' });
    await seedItem({
      identifier: 'e-dark',
      visibility: 'public',
      darkenedAt: new Date('2026-01-01T00:00:00Z'),
    });
    await seedItem({ identifier: 'f-pub', visibility: 'public' });

    const { ids, totals } = await drain(repo, q(), 1);
    expect(ids).toEqual(['a-pub', 'f-pub']);
    expect(totals.every((t) => t === 2)).toBe(true);
  });

  it('applies mediatype + collection + uploader filters, with the SearchDoc projection', async () => {
    const u1 = await seedUser('u1@ex.test');
    const u2 = await seedUser('u2@ex.test');
    await seedItem({
      identifier: 'keep',
      mediatype: 'texts',
      ownerId: u1,
      title: 'Alpha',
      collection: 'lib',
      downloads: '42',
      viewCount: 2,
      favoriteCount: 1,
    });
    await seedItem({
      identifier: 'wrong-type',
      mediatype: 'audio',
      ownerId: u1,
      collection: 'lib',
    });
    await seedItem({ identifier: 'wrong-coll', mediatype: 'texts', ownerId: u1 });
    await seedItem({
      identifier: 'wrong-owner',
      mediatype: 'texts',
      ownerId: u2,
      collection: 'lib',
    });

    const page = await repo.scrape(q({ mediatype: 'texts', collection: ['lib'], uploader: u1 }), {
      count: 100,
    });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      identifier: 'keep',
      title: 'Alpha',
      mediatype: 'texts',
      downloads: 42,
      views: 2,
      favorites: 1,
    });
    expect(page.total).toBe(1);
  });

  it('scrapeCount equals scrape.total (browse, filtered, and full-text) without a page query', async () => {
    const u1 = await seedUser('cu1@ex.test');
    const u2 = await seedUser('cu2@ex.test');
    await seedItem({ identifier: 'c-pub-a', mediatype: 'texts', ownerId: u1, title: 'alpha one' });
    await seedItem({ identifier: 'c-pub-b', mediatype: 'texts', ownerId: u2, title: 'alpha two' });
    await seedItem({ identifier: 'c-pub-c', mediatype: 'audio', ownerId: u1, title: 'beta' });
    await seedItem({ identifier: 'c-unlisted', visibility: 'unlisted', ownerId: u1 });
    await seedItem({ identifier: 'c-private', visibility: 'private', ownerId: u1 });
    await seedItem({ identifier: 'c-draft', visibility: 'public', state: 'draft' });
    await seedItem({
      identifier: 'c-dark',
      visibility: 'public',
      darkenedAt: new Date('2026-01-01T00:00:00Z'),
    });

    for (const query of [
      q(),
      q({ mediatype: 'texts' }),
      q({ mediatype: 'audio' }),
      q({ uploader: u1 }),
      q({ text: 'alpha' }),
      q({ mediatype: 'texts', text: 'alpha', uploader: u2 }),
      q({ mediatype: 'nonsense' }),
    ]) {
      const full = await repo.scrape(query, { count: 100 });
      expect(await repo.scrapeCount(query)).toBe(full.total);
    }
  });

  it('a cursor minted by the in-memory repo is interchangeable with the Prisma repo', async () => {
    await seedPublic(4);
    // Same ids in the in-memory repo; mint page-1's cursor there.
    const mem = new InMemoryItemRepository();
    for (let i = 0; i < 4; i++) {
      await mem.ensureItem({
        identifier: `item-${String(i).padStart(3, '0')}`,
        visibility: 'public',
        createIfAbsent: true,
      });
    }
    const memP1 = await mem.scrape(q(), { count: 2 });
    expect(memP1.nextCursor).toBeTypeOf('string');
    // Feed the in-memory cursor to the Prisma repo — it must resume at the same place.
    const dbP2 = await repo.scrape(q(), { count: 2, cursor: memP1.nextCursor! });
    expect(dbP2.items.map((d) => d.identifier)).toEqual(['item-002', 'item-003']);
    expect(dbP2.nextCursor).toBeUndefined();
  });
});
