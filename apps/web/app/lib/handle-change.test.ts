import { describe, expect, it } from 'vitest';
import { currentHandleFor, setHandle } from './handle-change';

/** A tiny in-memory stand-in for the two tables the rules touch. */
function fakeDb(users: Record<string, string | null>, retired: Record<string, { userId: string | null; retiredAt: Date }> = {}) {
  const tx = {
    $executeRaw: async () => 1,
    user: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id in users ? { username: users[where.id] } : null,
      updateMany: async ({ where, data }: { where: { id: string; username: string | null }; data: { username: string } }) => {
        if (users[where.id] !== where.username) return { count: 0 };
        if (Object.entries(users).some(([id, u]) => id !== where.id && u === data.username)) {
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        users[where.id] = data.username;
        return { count: 1 };
      },
    },
    retiredHandle: {
      findUnique: async ({ where }: { where: { handle: string } }) => {
        const r = retired[where.handle];
        return r ? { handle: where.handle, ...r, user: r.userId ? { username: users[r.userId] ?? null } : null } : null;
      },
      findFirst: async ({ where }: { where: { userId: string } }) =>
        Object.values(retired)
          .filter((r) => r.userId === where.userId)
          .sort((a, b) => b.retiredAt.getTime() - a.retiredAt.getTime())[0] ?? null,
      delete: async ({ where }: { where: { handle: string } }) => void delete retired[where.handle],
      upsert: async ({ where, create }: { where: { handle: string }; create: { userId: string; retiredAt: Date } }) =>
        void (retired[where.handle] = { userId: create.userId, retiredAt: create.retiredAt }),
    },
  };
  return { db: { ...tx, $transaction: (fn: (t: typeof tx) => unknown) => fn(tx) } as never, users, retired };
}
const day = (n: number) => new Date(Date.UTC(2026, 10, 17) + n * 86_400_000);

describe('the address of a person\'s page', () => {
  it('first choice: free, checked for format and reserved names', async () => {
    const { db, users } = fakeDb({ a: null });
    expect(await setHandle('a', ' Ada_L ', db, day(0))).toEqual({ ok: true, changed: true });
    expect(users.a).toBe('ada_l');
    expect((await setHandle('a', '../x', fakeDb({ a: null }).db)).ok).toBe(false);
    expect(await setHandle('a', 'admin', fakeDb({ a: null }).db)).toMatchObject({ ok: false, status: 400 });
  });

  it('a change keeps the old address for its holder and sends it to the new one', async () => {
    const { db, users, retired } = fakeDb({ a: 'old', b: null });
    expect(await setHandle('a', 'new', db, day(0))).toEqual({ ok: true, changed: true });
    expect(users.a).toBe('new');
    expect(retired.old?.userId).toBe('a');
    expect(await currentHandleFor('old', db)).toBe('new');
    // nobody else can take the old address
    expect(await setHandle('b', 'old', db, day(1))).toMatchObject({ ok: false, status: 409 });
  });

  it('allows one change every 30 days, and says from when', async () => {
    const { db, users } = fakeDb({ a: 'one' });
    await setHandle('a', 'two', db, day(0));
    const soon = await setHandle('a', 'three', db, day(10));
    expect(soon).toMatchObject({ ok: false, status: 429 });
    expect(soon.ok === false && soon.error).toContain('2026-12-17');
    expect(users.a).toBe('two');
    expect(await setHandle('a', 'three', db, day(31))).toEqual({ ok: true, changed: true });
  });

  it('the holder may take a former address back', async () => {
    const { db, users, retired } = fakeDb({ a: 'one' });
    await setHandle('a', 'two', db, day(0));
    expect(await setHandle('a', 'one', db, day(40))).toEqual({ ok: true, changed: true });
    expect(users.a).toBe('one');
    expect(retired.one).toBeUndefined();
    expect(retired.two?.userId).toBe('a');
  });

  it('an address in use is taken; the same address again is not a change', async () => {
    const { db } = fakeDb({ a: 'mine', b: 'theirs' });
    expect(await setHandle('a', 'theirs', db, day(0))).toMatchObject({ ok: false, status: 409 });
    expect(await setHandle('a', 'MINE', db, day(0))).toEqual({ ok: true, changed: false });
  });
});
