import { describe, expect, it, vi } from 'vitest';
import { publishItems, withdrawItems } from './owner-items';
import type { Db } from '@ia-foss/db';

/**
 * Unit-level proof of the owner self-service write scoping. These are security-critical: the `where`
 * clause is the ONLY thing standing between a signed-in user and someone else's (or a moderator's)
 * item. We inject a fake Prisma so we can assert the exact filter without a database:
 *  - both ops are scoped to `createdById: userId` (never a request-supplied owner);
 *  - withdraw only touches currently-public items (public → private);
 *  - publish only touches private items AND carries `darkenedAt: null` — the hard moderation guard
 *    so an owner can never un-hide a darkened (451) item by publishing it;
 *  - identifiers are trimmed, blanks dropped, and capped at 500;
 *  - an empty/blank id list is a no-op that never calls the DB.
 */

function fakeDb(count: number): { db: Db; updateMany: ReturnType<typeof vi.fn> } {
  const updateMany = vi.fn().mockResolvedValue({ count });
  const db = { item: { updateMany } } as unknown as Db;
  return { db, updateMany };
}

describe('withdrawItems', () => {
  it('flips the caller’s own public items to private and returns the changed count', async () => {
    const { db, updateMany } = fakeDb(2);
    const n = await withdrawItems('user1', ['a', 'b'], db);
    expect(n).toBe(2);
    expect(updateMany).toHaveBeenCalledWith({
      where: { identifier: { in: ['a', 'b'] }, createdById: 'user1', visibility: 'public', darkenedAt: null },
      data: { visibility: 'private' },
    });
  });

  it('trims, drops blanks, and caps the id list at 500; empty ⇒ no DB call', async () => {
    const { db, updateMany } = fakeDb(0);
    expect(await withdrawItems('user1', ['  ', ''], db)).toBe(0);
    expect(updateMany).not.toHaveBeenCalled();

    const many = Array.from({ length: 600 }, (_, i) => ` id${i} `);
    await withdrawItems('user1', many, db);
    const where = updateMany.mock.calls[0]![0].where as { identifier: { in: string[] } };
    expect(where.identifier.in).toHaveLength(500);
    expect(where.identifier.in[0]).toBe('id0'); // trimmed
  });
});

describe('publishItems', () => {
  it('flips the caller’s own private+active items to public, guarded by state+darkenedAt', async () => {
    const { db, updateMany } = fakeDb(1);
    const n = await publishItems('user1', ['a'], db);
    expect(n).toBe(1);
    // state: 'active' keeps drafts out; darkenedAt: null keeps moderator-darkened items out.
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        identifier: { in: ['a'] },
        createdById: 'user1',
        visibility: 'private',
        state: 'active',
        darkenedAt: null,
      },
      data: { visibility: 'public' },
    });
  });

  it('empty/blank id list is a no-op that never touches the DB', async () => {
    const { db, updateMany } = fakeDb(0);
    expect(await publishItems('user1', ['   '], db)).toBe(0);
    expect(updateMany).not.toHaveBeenCalled();
  });
});
