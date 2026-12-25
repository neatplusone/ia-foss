import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@ia-foss/db';
import { PrismaItemRepository } from '../repo/prisma.js';

/**
 * DB-verified `listOwnedItems` (the authed `/services/my-items` repo method), against a real
 * Postgres. Proves the Prisma path matches the in-memory double (`my-items.test.ts`): it returns
 * ONLY the owner's items across EVERY visibility (public/unlisted/private) and state
 * (draft/active/darked), darkened included, newest-first; it never returns another user's items or a
 * null-owner (legacy) item; and the owner-only `visibility`/`state`/`darkened` fields plus the
 * title + effective-downloads projection are correct from the columns + metadata rows.
 *
 * Gated on `ITEMS_TEST_DATABASE_URL` (unset ⇒ skip); a hard guard refuses any DB not ending in
 * `_test`. Items reference `auth.user` via `createdById`, so each test truncates the auth+items
 * graph and seeds real user rows.
 *
 * Run (inside the project's dev container):
 *   ITEMS_TEST_DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items_test" \
 *     pnpm exec vitest run src/routes/my-items.db.test.ts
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

describeDb('PrismaItemRepository.listOwnedItems (authed my-items feed)', () => {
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

  /** Create an item row with a title (+ optional downloads) metadata row, owner, visibility, state,
   *  darken marker, and a pinned createdAt so ordering is deterministic. */
  async function seedItem(opts: {
    identifier: string;
    ownerId?: string;
    visibility?: 'public' | 'unlisted' | 'private';
    state?: 'draft' | 'active' | 'darked';
    darkenedAt?: Date | null;
    createdAt: Date;
    downloads?: string;
    viewCount?: number;
    favoriteCount?: number;
    /** Optional multivalued facet metadata (subject/creator/collection/language) + a year source. */
    facets?: { subject?: string[]; creator?: string[]; collection?: string[]; language?: string[]; date?: string };
  }): Promise<void> {
    const meta: { key: string; value: string; idx: number }[] = [
      { key: 'title', value: `Title ${opts.identifier}`, idx: 0 },
    ];
    if (opts.downloads !== undefined) meta.push({ key: 'downloads', value: opts.downloads, idx: 0 });
    if (opts.facets) {
      for (const key of ['subject', 'creator', 'collection', 'language'] as const) {
        (opts.facets[key] ?? []).forEach((value, idx) => meta.push({ key, value, idx }));
      }
      if (opts.facets.date !== undefined) meta.push({ key: 'date', value: opts.facets.date, idx: 0 });
    }
    await prisma.item.create({
      data: {
        identifier: opts.identifier,
        mediatype: 'texts',
        visibility: opts.visibility ?? 'public',
        state: opts.state ?? 'active',
        darkenedAt: opts.darkenedAt ?? null,
        createdAt: opts.createdAt,
        viewCount: opts.viewCount ?? 0,
        favoriteCount: opts.favoriteCount ?? 0,
        downloadCount: 0,
        ...(opts.ownerId ? { createdById: opts.ownerId } : {}),
        metadata: { create: meta },
      },
    });
  }

  it('returns ONLY the owner’s items across every visibility/state, newest-first, with the badges', async () => {
    const a = await seedUser('a@ex.test');
    const b = await seedUser('b@ex.test');
    await seedItem({ identifier: 'a-pub', ownerId: a, visibility: 'public', createdAt: new Date('2026-01-05T00:00:00Z'), downloads: '7', viewCount: 2, favoriteCount: 1 });
    await seedItem({ identifier: 'a-unl', ownerId: a, visibility: 'unlisted', createdAt: new Date('2026-01-04T00:00:00Z') });
    await seedItem({ identifier: 'a-priv', ownerId: a, visibility: 'private', createdAt: new Date('2026-01-03T00:00:00Z') });
    await seedItem({ identifier: 'a-draft', ownerId: a, visibility: 'public', state: 'draft', createdAt: new Date('2026-01-02T00:00:00Z') });
    await seedItem({ identifier: 'a-dark', ownerId: a, visibility: 'public', darkenedAt: new Date('2026-01-01T00:00:00Z'), createdAt: new Date('2026-01-01T00:00:00Z') });
    await seedItem({ identifier: 'b-pub', ownerId: b, visibility: 'public', createdAt: new Date('2026-02-01T00:00:00Z') });
    await seedItem({ identifier: 'legacy', visibility: 'private', createdAt: new Date('2026-03-01T00:00:00Z') }); // null owner

    const docs = await repo.listOwnedItems(a);
    // Newest-first, A's items only — never b-pub (B's) or legacy (null owner).
    expect(docs.map((d) => d.identifier)).toEqual(['a-pub', 'a-unl', 'a-priv', 'a-draft', 'a-dark']);

    const by = new Map(docs.map((d) => [d.identifier, d]));
    expect(by.get('a-pub')).toMatchObject({ visibility: 'public', state: 'active', darkened: false, title: 'Title a-pub', views: 2, favorites: 1, downloads: 7 });
    expect(by.get('a-unl')).toMatchObject({ visibility: 'unlisted', state: 'active', darkened: false });
    expect(by.get('a-priv')).toMatchObject({ visibility: 'private', state: 'active', darkened: false });
    expect(by.get('a-draft')).toMatchObject({ visibility: 'public', state: 'draft', darkened: false });
    expect(by.get('a-dark')).toMatchObject({ visibility: 'public', darkened: true });
  });

  it('projects the multivalued facet fields + a derived year (owner grid Filters rail)', async () => {
    const a = await seedUser('a3@ex.test');
    await seedItem({
      identifier: 'faceted',
      ownerId: a,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      facets: {
        subject: ['science fiction', 'time travel'],
        creator: ['H. G. Wells'],
        collection: ['texts'],
        language: ['eng'],
        date: '1895',
      },
    });
    await seedItem({ identifier: 'bare', ownerId: a, createdAt: new Date('2025-01-01T00:00:00Z') });

    const by = new Map((await repo.listOwnedItems(a)).map((d) => [d.identifier, d]));
    expect(by.get('faceted')).toMatchObject({
      subject: ['science fiction', 'time travel'],
      creator: ['H. G. Wells'],
      collection: ['texts'],
      language: ['eng'],
      year: 1895,
    });
    // An item with no facet metadata carries none of the facet keys (so the client hides empties).
    const bare = by.get('bare')!;
    expect(bare).not.toHaveProperty('subject');
    expect(bare).not.toHaveProperty('year');
  });

  it('a different user sees only their own item; an empty userId returns []', async () => {
    const a = await seedUser('a2@ex.test');
    const b = await seedUser('b2@ex.test');
    await seedItem({ identifier: 'a-only', ownerId: a, createdAt: new Date('2026-01-01T00:00:00Z') });
    await seedItem({ identifier: 'b-only', ownerId: b, createdAt: new Date('2026-01-01T00:00:00Z') });
    expect((await repo.listOwnedItems(b)).map((d) => d.identifier)).toEqual(['b-only']);
    expect(await repo.listOwnedItems('')).toEqual([]);
  });
});
