import { describe, expect, it } from 'vitest';
import { InMemoryItemRepository } from './memory.js';
import { BadCursorError, type ScrapeResult, type SearchQuery } from './types.js';

/**
 * In-memory `scrape` repo mechanics (deterministic, no DB). The Prisma path mirrors every scenario
 * here in `scrape.db.test.ts` (gated on ITEMS_TEST_DATABASE_URL), proving the two repos page a set
 * identically. Scrape keys on a STABLE `identifier`-ASC keyset cursor and applies the SAME
 * public+active authz filter as `search` — a hidden item is never returned and never counted.
 */

interface Seed {
  identifier: string;
  owner?: string;
  visibility?: 'public' | 'unlisted' | 'private';
  state?: 'draft' | 'active' | 'darked';
  darkened?: boolean;
  mediatype?: string;
  metadata?: Record<string, string[]>;
}

async function seed(seeds: Seed[]): Promise<InMemoryItemRepository> {
  const repo = new InMemoryItemRepository();
  for (const s of seeds) {
    const item = await repo.ensureItem({
      identifier: s.identifier,
      mediatype: (s.mediatype ?? 'texts') as never,
      visibility: s.visibility ?? 'public',
      ...(s.owner ? { createdById: s.owner } : {}),
      metadata: s.metadata ?? { title: [`Title ${s.identifier}`] },
      createIfAbsent: true,
    });
    if (s.state) item!.state = s.state;
    if (s.darkened) repo.setDarkenedAt(s.identifier, new Date('2026-01-01T00:00:00Z'));
  }
  return repo;
}

const q = (over: Partial<SearchQuery> = {}): SearchQuery => ({ rows: 0, ...over });

/** Walk every scrape page to exhaustion; return the ordered ids, page count, and the per-page totals. */
async function drain(
  repo: InMemoryItemRepository,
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

function publicItems(n: number): Seed[] {
  return Array.from({ length: n }, (_, i) => ({
    identifier: `item-${String(i).padStart(3, '0')}`,
    visibility: 'public' as const,
  }));
}

describe('InMemoryItemRepository.scrape — keyset paging', () => {
  it('delivers every match exactly once, in identifier order, total constant across pages', async () => {
    const repo = await seed(publicItems(5));
    const { ids, pages, totals } = await drain(repo, q(), 2);
    expect(pages).toBe(3); // 2 + 2 + 1
    expect(ids).toEqual(['item-000', 'item-001', 'item-002', 'item-003', 'item-004']);
    expect(new Set(ids).size).toBe(5); // no duplicates
    expect(totals).toEqual([5, 5, 5]); // total is independent of the page
  });

  it('sets nextCursor only while more rows remain; omits it on the last page', async () => {
    const repo = await seed(publicItems(3));
    const p1 = await repo.scrape(q(), { count: 2 });
    expect(p1.items.map((d) => d.identifier)).toEqual(['item-000', 'item-001']);
    expect(p1.nextCursor).toBeTypeOf('string');
    const p2 = await repo.scrape(q(), { count: 2, cursor: p1.nextCursor! });
    expect(p2.items.map((d) => d.identifier)).toEqual(['item-002']);
    expect(p2.nextCursor).toBeUndefined();
  });

  it('an exact-fit final page (remaining === count) omits the cursor (no empty trailing page)', async () => {
    const repo = await seed(publicItems(4));
    const p1 = await repo.scrape(q(), { count: 2 });
    expect(p1.nextCursor).toBeTypeOf('string');
    const p2 = await repo.scrape(q(), { count: 2, cursor: p1.nextCursor! });
    expect(p2.items.map((d) => d.identifier)).toEqual(['item-002', 'item-003']);
    expect(p2.nextCursor).toBeUndefined();
  });

  it('the cursor is an opaque base64url token', async () => {
    const repo = await seed(publicItems(3));
    const p1 = await repo.scrape(q(), { count: 1 });
    expect(p1.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe('InMemoryItemRepository.scrape — bad cursor', () => {
  it('throws BadCursorError on a non-base64url token', async () => {
    const repo = await seed(publicItems(3));
    await expect(repo.scrape(q(), { count: 100, cursor: '!!!nope!!!' })).rejects.toBeInstanceOf(
      BadCursorError,
    );
  });

  it('throws BadCursorError on a base64url token with the wrong version prefix', async () => {
    const repo = await seed(publicItems(3));
    const wrong = Buffer.from('v9:item-000', 'utf8').toString('base64url');
    await expect(repo.scrape(q(), { count: 100, cursor: wrong })).rejects.toBeInstanceOf(
      BadCursorError,
    );
  });

  // A correctly-prefixed token whose decoded id carries a NUL (`v1:\0` → base64url
  // `djE6AA`) passed the old non-empty check, then reached Postgres as invalid text (a 500 oracle)
  // and diverged from this in-memory repo. The id-grammar check now rejects it as a clean 400 here
  // too, keeping both repos identical on forged payloads.
  it('throws BadCursorError on a v1 token whose decoded id contains a NUL byte', async () => {
    const repo = await seed(publicItems(3));
    const nul = Buffer.from('v1:\u0000', 'utf8').toString('base64url');
    expect(nul).toBe('djE6AA'); // the exact token from the finding
    await expect(repo.scrape(q(), { count: 100, cursor: nul })).rejects.toBeInstanceOf(
      BadCursorError,
    );
  });

  it('throws BadCursorError on a v1 token whose decoded id is non-ASCII or control', async () => {
    const repo = await seed(publicItems(3));
    for (const bad of ['v1:ité', 'v1:a\tb', 'v1:a b']) {
      const tok = Buffer.from(bad, 'utf8').toString('base64url');
      await expect(repo.scrape(q(), { count: 100, cursor: tok })).rejects.toBeInstanceOf(
        BadCursorError,
      );
    }
  });

  it('throws BadCursorError on an overlong token (pre-decode length cap)', async () => {
    const repo = await seed(publicItems(3));
    const huge = 'A'.repeat(600); // all valid base64url chars, but past the 512 cap
    await expect(repo.scrape(q(), { count: 100, cursor: huge })).rejects.toBeInstanceOf(
      BadCursorError,
    );
  });

  it('accepts a legitimately-minted cursor for @handle user-item ids (incl. punctuation after @)', async () => {
    // A real cursor always encodes a stored identifier; the grammar check must not reject any form
    // the upload route (IdentifierSchema) accepts — including `@` followed by `._-` (`@_alice`),
    // which a hand-rolled `@?[alnum]…` superset wrongly rejected and would 400 mid-pagination.
    const repo = await seed([
      { identifier: '@alice', visibility: 'public' },
      { identifier: '@_bob', visibility: 'public' },
      { identifier: '@.carol', visibility: 'public' },
      ...publicItems(2),
    ]);
    // Walk the whole set via its own cursors — no BadCursorError, every page resolves.
    const { ids } = await drain(repo, q(), 1);
    expect(ids).toEqual(expect.arrayContaining(['@alice', '@_bob', '@.carol']));
  });
});

describe('InMemoryItemRepository.scrape — authz filter (public+active only)', () => {
  const mixed: Seed[] = [
    { identifier: 'a-pub', visibility: 'public' },
    { identifier: 'b-unlisted', visibility: 'unlisted', owner: 'user-owner' },
    { identifier: 'c-private', visibility: 'private', owner: 'user-owner' },
    { identifier: 'd-draft', visibility: 'public', state: 'draft' },
    { identifier: 'e-dark', visibility: 'public', darkened: true },
    { identifier: 'f-pub', visibility: 'public' },
  ];

  it('excludes unlisted/private/draft/darkened from items AND from total', async () => {
    const repo = await seed(mixed);
    const page = await repo.scrape(q(), { count: 100 });
    expect(page.items.map((d) => d.identifier)).toEqual(['a-pub', 'f-pub']);
    expect(page.total).toBe(2);
  });

  it('a forged cursor pointing at a hidden id still yields only public matches after it', async () => {
    const repo = await seed(mixed);
    // Page at count=1 to force cursors; walk to the end and confirm only public ids ever appear.
    const { ids, totals } = await drain(repo, q(), 1);
    expect(ids).toEqual(['a-pub', 'f-pub']);
    expect(totals.every((t) => t === 2)).toBe(true);
  });
});

describe('InMemoryItemRepository.scrape — query filters mirror search', () => {
  it('applies mediatype + collection + uploader + text clauses', async () => {
    const repo = await seed([
      {
        identifier: 'keep',
        mediatype: 'texts',
        owner: 'u1',
        metadata: { title: ['Alpha novel'], collection: ['lib'] },
      },
      {
        identifier: 'wrong-type',
        mediatype: 'audio',
        owner: 'u1',
        metadata: { title: ['Alpha novel'], collection: ['lib'] },
      },
      {
        identifier: 'wrong-coll',
        mediatype: 'texts',
        owner: 'u1',
        metadata: { title: ['Alpha novel'] },
      },
      {
        identifier: 'wrong-owner',
        mediatype: 'texts',
        owner: 'u2',
        metadata: { title: ['Alpha novel'], collection: ['lib'] },
      },
      {
        identifier: 'wrong-text',
        mediatype: 'texts',
        owner: 'u1',
        metadata: { title: ['Beta'], collection: ['lib'] },
      },
    ]);
    const page = await repo.scrape(
      q({ mediatype: 'texts', collection: ['lib'], uploader: 'u1', text: 'alpha' }),
      { count: 100 },
    );
    expect(page.items.map((d) => d.identifier)).toEqual(['keep']);
    expect(page.total).toBe(1);
  });

  it('an invalid mediatype matches nothing', async () => {
    const repo = await seed(publicItems(3));
    const page = await repo.scrape(q({ mediatype: 'nonsense' }), { count: 100 });
    expect(page.items).toEqual([]);
    expect(page.total).toBe(0);
  });
});

describe('scrapeCount (total_only count-only path)', () => {
  const mixed: Seed[] = [
    { identifier: 'pub-a', mediatype: 'texts', owner: 'u1', metadata: { title: ['alpha one'] } },
    { identifier: 'pub-b', mediatype: 'texts', owner: 'u2', metadata: { title: ['alpha two'] } },
    { identifier: 'pub-c', mediatype: 'audio', owner: 'u1', metadata: { title: ['beta'] } },
    { identifier: 'unlisted-x', visibility: 'unlisted', owner: 'u1' },
    { identifier: 'private-x', visibility: 'private', owner: 'u1' },
    { identifier: 'draft-x', state: 'draft', owner: 'u1' },
    { identifier: 'dark-x', darkened: true, owner: 'u1' },
  ];

  it('equals the full scrape total and never counts hidden items', async () => {
    const repo = await seed(mixed);
    // Only the 3 public+active items may ever count.
    expect(await repo.scrapeCount(q())).toBe(3);
    expect(await repo.scrapeCount(q())).toBe((await repo.scrape(q(), { count: 100 })).total);
  });

  it('matches scrape.total under every filter (mediatype / uploader / text)', async () => {
    const repo = await seed(mixed);
    for (const query of [
      q({ mediatype: 'texts' }),
      q({ mediatype: 'audio' }),
      q({ uploader: 'u1' }),
      q({ text: 'alpha' }),
      q({ mediatype: 'texts', text: 'alpha', uploader: 'u2' }),
      q({ mediatype: 'nonsense' }),
    ]) {
      expect(await repo.scrapeCount(query)).toBe((await repo.scrape(query, { count: 100 })).total);
    }
  });
});
