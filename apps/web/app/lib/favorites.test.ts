import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@ia-foss/db';
import { setFavorite } from './favorites';

/**
 * A minimal in-memory Prisma double covering exactly the calls `setFavorite` makes:
 *   item.findUnique ({identifier}→id | {id}→favoriteCount), item.update (increment | set),
 *   favorite.createMany ({skipDuplicates}), favorite.deleteMany, and $transaction(fn)→fn(self).
 * `items` maps identifier→{id, favoriteCount}; `rows` is the set of `${userId}:${itemId}` keys.
 */
type FakeItem = { id: string; favoriteCount: number; visibility?: string; darkenedAt?: Date | null; createdById?: string | null };
function makeMockPrisma(items: Record<string, FakeItem>, rows: Set<string>) {
  const itemById = (id: string) => Object.values(items).find((i) => i.id === id);
  const prisma = {
    item: {
      findUnique: vi.fn(async ({ where }: { where: { identifier?: string; id?: string } }) => {
        if (where.identifier !== undefined) {
          const it = items[where.identifier];
          return it
            ? { id: it.id, state: 'active', visibility: it.visibility ?? 'public', darkenedAt: it.darkenedAt ?? null, createdById: it.createdById ?? null }
            : null;
        }
        const it = itemById(where.id!);
        return it ? { favoriteCount: it.favoriteCount } : null;
      }),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: { favoriteCount: number | { increment: number } };
        }) => {
          const it = itemById(where.id)!;
          if (typeof data.favoriteCount === 'object' && 'increment' in data.favoriteCount) {
            it.favoriteCount += data.favoriteCount.increment;
          } else {
            it.favoriteCount = data.favoriteCount;
          }
          return { favoriteCount: it.favoriteCount };
        },
      ),
    },
    favorite: {
      createMany: vi.fn(async ({ data }: { data: { userId: string; itemId: string }[] }) => {
        let count = 0;
        for (const d of data) {
          const key = `${d.userId}:${d.itemId}`;
          if (!rows.has(key)) {
            rows.add(key);
            count += 1;
          }
        }
        return { count };
      }),
      deleteMany: vi.fn(async ({ where }: { where: { userId: string; itemId: string } }) => {
        const key = `${where.userId}:${where.itemId}`;
        if (rows.has(key)) {
          rows.delete(key);
          return { count: 1 };
        }
        return { count: 0 };
      }),
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  return prisma as unknown as PrismaClient;
}

const U = 'user1';

describe('setFavorite — add', () => {
  it('inserts the row and bumps the count when not yet favorited', async () => {
    const rows = new Set<string>();
    const prisma = makeMockPrisma({ demo: { id: 'i1', favoriteCount: 0 } }, rows);
    const res = await setFavorite(U, 'demo', true, prisma);
    expect(res).toEqual({ favorited: true, favorites: 1 });
    expect(rows.has('user1:i1')).toBe(true);
  });

  it('is idempotent: favoriting again does not double-count', async () => {
    const rows = new Set<string>();
    const prisma = makeMockPrisma({ demo: { id: 'i1', favoriteCount: 0 } }, rows);
    const first = await setFavorite(U, 'demo', true, prisma);
    const second = await setFavorite(U, 'demo', true, prisma);
    expect(first).toEqual({ favorited: true, favorites: 1 });
    expect(second).toEqual({ favorited: true, favorites: 1 }); // unchanged
  });
});

describe('setFavorite — remove', () => {
  it('deletes the row and decrements the count when favorited', async () => {
    const rows = new Set<string>(['user1:i1']);
    const prisma = makeMockPrisma({ demo: { id: 'i1', favoriteCount: 3 } }, rows);
    const res = await setFavorite(U, 'demo', false, prisma);
    expect(res).toEqual({ favorited: false, favorites: 2 });
    expect(rows.has('user1:i1')).toBe(false);
  });

  it('is idempotent: unfavoriting when not favorited is a no-op', async () => {
    const rows = new Set<string>();
    const prisma = makeMockPrisma({ demo: { id: 'i1', favoriteCount: 5 } }, rows);
    const res = await setFavorite(U, 'demo', false, prisma);
    expect(res).toEqual({ favorited: false, favorites: 5 }); // unchanged
  });

  it('never drives the count below zero', async () => {
    // A row exists but the denormalized count is already 0 (defensive): must clamp at 0.
    const rows = new Set<string>(['user1:i1']);
    const prisma = makeMockPrisma({ demo: { id: 'i1', favoriteCount: 0 } }, rows);
    const res = await setFavorite(U, 'demo', false, prisma);
    expect(res).toEqual({ favorited: false, favorites: 0 });
  });
});

describe('setFavorite — unknown item', () => {
  it('returns null when the identifier is not an item in this instance', async () => {
    const prisma = makeMockPrisma({}, new Set<string>());
    const res = await setFavorite(U, 'nope', true, prisma);
    expect(res).toBeNull();
  });
});

describe('setFavorite — only items the person may see', () => {
  it('refuses to add a favorite to someone else\'s private item or a darkened one, as if missing', async () => {
    const m = makeMockPrisma(
      {
        priv: { id: 'p1', favoriteCount: 0, visibility: 'private', createdById: 'owner' },
        dark: { id: 'd1', favoriteCount: 0, darkenedAt: new Date() },
      },
      new Set(),
    );
    expect(await setFavorite('stranger', 'priv', true, m)).toBeNull();
    expect(await setFavorite('stranger', 'dark', true, m)).toBeNull();
    expect((m as unknown as { item: { update: ReturnType<typeof vi.fn> } }).item.update).not.toHaveBeenCalled();
  });

  it('lets the uploader favorite their own private item', async () => {
    const m = makeMockPrisma({ priv: { id: 'p1', favoriteCount: 0, visibility: 'private', createdById: 'owner' } }, new Set());
    expect(await setFavorite('owner', 'priv', true, m)).toMatchObject({ favorited: true });
  });
});
