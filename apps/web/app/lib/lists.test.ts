import { describe, expect, it } from 'vitest';
import type { PrismaClient } from '@ia-foss/db';
import {
  getUserLists,
  getListMembershipForItem,
  getListWithItems,
  createList,
  addItemToList,
  removeItemFromList,
} from './lists';

/**
 * A minimal in-memory Prisma double covering exactly the calls the Lists lib makes:
 *   item.findUnique ({identifier}→id)        — via the shared resolveItemId
 *   list.findMany   ({userId}, _count.items | {id,title})
 *   list.findFirst  ({id,userId}, items?)     — the OWNERSHIP guard + getListWithItems
 *   list.create / list.update
 *   listItem.createMany ({skipDuplicates}) / listItem.deleteMany / listItem.findMany
 *   $transaction(fn) → fn(self)
 * `items` maps identifier→{id}; lists + members are plain in-memory structures. Returned rows carry
 * every field (the code only reads the ones it `select`s), plus a computed `_count` and `items` list.
 */
function makeMockPrisma(items: Record<string, { id: string }>) {
  const identifierById = new Map<string, string>();
  for (const [identifier, v] of Object.entries(items)) identifierById.set(v.id, identifier);

  interface ListRow {
    id: string;
    userId: string;
    title: string;
    description: string | null;
    updatedAt: number; // monotonic clock so "updatedAt desc" is deterministic
  }
  const lists: ListRow[] = [];
  const members: { listId: string; itemId: string; seq: number }[] = [];
  let clock = 1;
  let idSeq = 1;

  const decorate = (l: ListRow) => ({
    ...l,
    _count: { items: members.filter((m) => m.listId === l.id).length },
    items: members
      .filter((m) => m.listId === l.id)
      .sort((a, b) => b.seq - a.seq)
      .map((m) => ({ item: { identifier: identifierById.get(m.itemId) ?? m.itemId } })),
  });

  const prisma = {
    item: {
      findUnique: async ({ where }: { where: { identifier: string } }) => {
        const it = items[where.identifier];
        return it
          ? { id: it.id, state: 'active', visibility: (it as { visibility?: string }).visibility ?? 'public', darkenedAt: null, createdById: null }
          : null;
      },
    },
    list: {
      findMany: async ({ where }: { where: { userId: string } }) =>
        lists
          .filter((l) => l.userId === where.userId)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map(decorate),
      findFirst: async ({ where }: { where: { id: string; userId: string } }) => {
        const l = lists.find((x) => x.id === where.id && x.userId === where.userId);
        return l ? decorate(l) : null;
      },
      create: async ({
        data,
      }: {
        data: { userId: string; title: string; description: string | null };
      }) => {
        const row: ListRow = {
          id: `L${idSeq++}`,
          userId: data.userId,
          title: data.title,
          description: data.description,
          updatedAt: clock++,
        };
        lists.push(row);
        return { id: row.id, title: row.title, description: row.description };
      },
      update: async ({ where }: { where: { id: string } }) => {
        const l = lists.find((x) => x.id === where.id);
        if (l) l.updatedAt = clock++;
        return l ? { id: l.id } : null;
      },
    },
    listItem: {
      createMany: async ({ data }: { data: { listId: string; itemId: string }[] }) => {
        let count = 0;
        for (const d of data) {
          const exists = members.some((m) => m.listId === d.listId && m.itemId === d.itemId);
          if (!exists) {
            members.push({ listId: d.listId, itemId: d.itemId, seq: clock++ });
            count += 1;
          }
        }
        return { count };
      },
      deleteMany: async ({ where }: { where: { listId: string; itemId: string } }) => {
        const before = members.length;
        for (let i = members.length - 1; i >= 0; i -= 1) {
          if (members[i]!.listId === where.listId && members[i]!.itemId === where.itemId) {
            members.splice(i, 1);
          }
        }
        return { count: before - members.length };
      },
      findMany: async ({ where }: { where: { itemId: string; list: { userId: string } } }) =>
        members
          .filter((m) => {
            const l = lists.find((x) => x.id === m.listId);
            return m.itemId === where.itemId && l?.userId === where.list.userId;
          })
          .map((m) => ({ listId: m.listId })),
    },
    $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma),
  };
  return prisma as unknown as PrismaClient;
}

const U = 'user1';
const OTHER = 'user2';

describe('createList + getUserLists', () => {
  it('creates a private list and lists it back with a zero item count', async () => {
    const prisma = makeMockPrisma({});
    const created = await createList(U, 'Mixtapes', 'my favourites', prisma);
    expect(created).toEqual({ id: 'L1', title: 'Mixtapes', description: 'my favourites', itemCount: 0 });
    const lists = await getUserLists(U, prisma);
    expect(lists).toEqual([{ id: 'L1', title: 'Mixtapes', description: 'my favourites', itemCount: 0 }]);
  });

  it('only returns the caller\'s own lists (never another user\'s)', async () => {
    const prisma = makeMockPrisma({});
    await createList(U, 'Mine', null, prisma);
    await createList(OTHER, 'Theirs', null, prisma);
    const mine = await getUserLists(U, prisma);
    expect(mine.map((l) => l.title)).toEqual(['Mine']);
  });
});

describe('addItemToList', () => {
  it('adds an item and reflects the count', async () => {
    const prisma = makeMockPrisma({ demo: { id: 'i1' } });
    const list = await createList(U, 'L', null, prisma);
    const outcome = await addItemToList(U, list.id, 'demo', prisma);
    expect(outcome).toBe('added');
    const [summary] = await getUserLists(U, prisma);
    expect(summary!.itemCount).toBe(1);
  });

  it('is idempotent: adding the same item again is a duplicate (no double count)', async () => {
    const prisma = makeMockPrisma({ demo: { id: 'i1' } });
    const list = await createList(U, 'L', null, prisma);
    expect(await addItemToList(U, list.id, 'demo', prisma)).toBe('added');
    expect(await addItemToList(U, list.id, 'demo', prisma)).toBe('duplicate');
    const [summary] = await getUserLists(U, prisma);
    expect(summary!.itemCount).toBe(1);
  });

  it('returns no-item for an unknown identifier', async () => {
    const prisma = makeMockPrisma({});
    const list = await createList(U, 'L', null, prisma);
    expect(await addItemToList(U, list.id, 'ghost', prisma)).toBe('no-item');
  });

  it('OWNERSHIP: refuses to add to a list owned by another user (no-list)', async () => {
    const prisma = makeMockPrisma({ demo: { id: 'i1' } });
    const theirs = await createList(OTHER, 'Theirs', null, prisma);
    // U attempts to add to user2's list id — must be rejected without touching it.
    expect(await addItemToList(U, theirs.id, 'demo', prisma)).toBe('no-list');
    // And the foreign list stays empty.
    const theirLists = await getUserLists(OTHER, prisma);
    expect(theirLists[0]!.itemCount).toBe(0);
  });
});

describe('removeItemFromList', () => {
  it('removes a member item', async () => {
    const prisma = makeMockPrisma({ demo: { id: 'i1' } });
    const list = await createList(U, 'L', null, prisma);
    await addItemToList(U, list.id, 'demo', prisma);
    expect(await removeItemFromList(U, list.id, 'demo', prisma)).toBe('removed');
    const [summary] = await getUserLists(U, prisma);
    expect(summary!.itemCount).toBe(0);
  });

  it('is idempotent: removing an item that is not in the list is a no-op (none)', async () => {
    const prisma = makeMockPrisma({ demo: { id: 'i1' } });
    const list = await createList(U, 'L', null, prisma);
    expect(await removeItemFromList(U, list.id, 'demo', prisma)).toBe('none');
  });

  it('OWNERSHIP: refuses to remove from another user\'s list (no-list)', async () => {
    const prisma = makeMockPrisma({ demo: { id: 'i1' } });
    const theirs = await createList(OTHER, 'Theirs', null, prisma);
    await addItemToList(OTHER, theirs.id, 'demo', prisma);
    expect(await removeItemFromList(U, theirs.id, 'demo', prisma)).toBe('no-list');
    // Their membership is untouched.
    const theirLists = await getUserLists(OTHER, prisma);
    expect(theirLists[0]!.itemCount).toBe(1);
  });
});

describe('getListMembershipForItem', () => {
  it('flags which of the user\'s lists contain the item', async () => {
    const prisma = makeMockPrisma({ demo: { id: 'i1' } });
    const a = await createList(U, 'A', null, prisma);
    const b = await createList(U, 'B', null, prisma);
    await addItemToList(U, a.id, 'demo', prisma);
    const membership = await getListMembershipForItem(U, 'demo', prisma);
    const byId = Object.fromEntries(membership.map((m) => [m.id, m.inList]));
    expect(byId[a.id]).toBe(true);
    expect(byId[b.id]).toBe(false);
  });

  it('returns the lists with all-false membership for an unknown item', async () => {
    const prisma = makeMockPrisma({});
    await createList(U, 'A', null, prisma);
    const membership = await getListMembershipForItem(U, 'ghost', prisma);
    expect(membership.every((m) => m.inList === false)).toBe(true);
    expect(membership).toHaveLength(1);
  });
});

describe('getListWithItems', () => {
  it('returns an owned list with its member identifiers', async () => {
    const prisma = makeMockPrisma({ demo: { id: 'i1' }, other: { id: 'i2' } });
    const list = await createList(U, 'L', 'desc', prisma);
    await addItemToList(U, list.id, 'demo', prisma);
    await addItemToList(U, list.id, 'other', prisma);
    const full = await getListWithItems(U, list.id, prisma);
    expect(full?.title).toBe('L');
    expect(full?.description).toBe('desc');
    // Newest-added first.
    expect(full?.identifiers).toEqual(['other', 'demo']);
  });

  it('OWNERSHIP: returns null for a list the caller does not own', async () => {
    const prisma = makeMockPrisma({ demo: { id: 'i1' } });
    const theirs = await createList(OTHER, 'Theirs', null, prisma);
    expect(await getListWithItems(U, theirs.id, prisma)).toBeNull();
  });
});
