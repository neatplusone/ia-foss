import { describe, expect, it, vi } from 'vitest';
import type { Db } from '@ia-foss/db';
import { getEditableItem, getOwnedItem, withRecord } from './owner-manage';
import { setItemVisibility, staffSetVisibility } from './owner-items';
import { readFilter } from './admin-items-filter';
import { itemConditions } from './admin-items';

/**
 * Who may change an item from the website: the account it belongs to, and the people who run the
 * archive. These rules are the only thing between a member and someone else's item, so each one is
 * pinned here against a fake database.
 */
const ROW = {
  id: 'i1', identifier: 'book', mediatype: 'texts', state: 'active', visibility: 'public', darkenedAt: null,
  itemSize: 10n, createdAt: new Date(0), updatedAt: new Date(0), createdById: 'alice', _count: { files: 1 },
};

function db(role: string | null) {
  const findFirst = vi.fn(async ({ where }: { where: { createdById?: string } }) =>
    where.createdById && where.createdById !== ROW.createdById ? null : ROW,
  );
  const findUnique = vi.fn(async () => (role ? { role } : null));
  return { db: { item: { findFirst }, user: { findUnique } } as unknown as Db, findFirst, findUnique };
}

describe('getEditableItem', () => {
  it('gives the uploader their own item without looking up a role', async () => {
    const f = db('uploader');
    expect(await getEditableItem('alice', 'book', f.db)).toMatchObject({ identifier: 'book', own: true, ownerId: 'alice' });
    expect(f.findUnique).not.toHaveBeenCalled();
  });

  it.each(['owner', 'admin', 'moderator'])('lets %s change someone else’s item, marked as not theirs', async (role) => {
    expect(await getEditableItem('staff', 'book', db(role).db)).toMatchObject({ own: false, ownerId: 'alice' });
  });

  it.each(['uploader', 'viewer', null])('refuses another member (%s)', async (role) => {
    expect(await getEditableItem('bob', 'book', db(role).db)).toBeNull();
  });

  it('refuses a signed-out visitor without touching the database', async () => {
    const f = db('owner');
    expect(await getEditableItem(undefined, 'book', f.db)).toBeNull();
    expect(f.findFirst).not.toHaveBeenCalled();
  });

  it('does not make staff the owner: reading files stays with the uploader', async () => {
    expect(await getOwnedItem('staff', 'book', db('owner').db)).toBeNull();
  });
});

describe('staffSetVisibility', () => {
  function tx(role: string | null, rows: { id: string; identifier: string; createdById: string | null }[]) {
    const findMany = vi.fn(async (_q: { where: Record<string, unknown> }) => rows);
    const updateMany = vi.fn(async (_q: { data: unknown }) => ({ count: rows.length }));
    const createMany = vi.fn(async (_q: { data: unknown }) => ({ count: rows.length }));
    const inner = {
      user: { findUnique: vi.fn(async () => (role ? { role, email: 's@x.test' } : null)) },
      item: { findMany, updateMany },
      auditLog: { createMany },
    };
    const outer = { $transaction: (fn: (t: typeof inner) => unknown) => fn(inner) } as unknown as Db;
    return { db: outer, findMany, updateMany, createMany };
  }
  const rows = [{ id: 'i1', identifier: 'book', createdById: 'alice' }];

  it('lets a moderator make someone else’s item private, and records who did it', async () => {
    const t = tx('moderator', rows);
    expect(await staffSetVisibility('mod', ['book'], 'private', t.db)).toBe(1);
    expect(t.findMany.mock.calls[0]![0].where).toMatchObject({
      visibility: 'public',
      OR: [{ createdById: null }, { createdById: { not: 'mod' } }],
    });
    expect(t.updateMany.mock.calls[0]![0].data).toEqual({ visibility: 'private' });
    expect(t.createMany.mock.calls[0]![0].data).toEqual([
      expect.objectContaining({ actor: 'mod', action: 'item.visibility.staff', target: 'book' }),
    ]);
  });

  it('lets only owners and administrators make it public again, never a darkened item', async () => {
    const mod = tx('moderator', rows);
    expect(await staffSetVisibility('mod', ['book'], 'public', mod.db)).toBe(0);
    expect(mod.updateMany).not.toHaveBeenCalled();
    const admin = tx('admin', rows);
    expect(await staffSetVisibility('adm', ['book'], 'public', admin.db)).toBe(1);
    expect(admin.findMany.mock.calls[0]![0].where).toMatchObject({ visibility: 'private', state: 'active', darkenedAt: null });
  });

  it.each(['uploader', 'viewer', null])('does nothing for a member (%s)', async (role) => {
    const t = tx(role, rows);
    expect(await staffSetVisibility('bob', ['book'], 'private', t.db)).toBe(0);
    expect(t.findMany).not.toHaveBeenCalled();
    expect(t.updateMany).not.toHaveBeenCalled();
  });
});

describe('Administration → Items: leaving a kind out', () => {
  it('reads -collection as everything except collections, and refuses anything else', () => {
    expect(readFilter({ kind: '-collection' }, '').filter.kind).toBe('-collection');
    const bad = readFilter({ kind: '-nonsense' }, '');
    expect(bad.filter.kind).toBe('');
    expect(bad.ignored).toContain('the kind');
  });

  it('asks the database for the other kinds, with the kind as a parameter', () => {
    const [c] = itemConditions(readFilter({ kind: '-collection' }, '').filter);
    expect(c!.sql).toContain('<>');
    expect(c!.values).toEqual(['collection']);
  });
});

describe('withRecord', () => {
  it('staff: the change only — the items service records it with the change', async () => {
    const record = vi.fn(async () => 'r1');
    const out = await withRecord(false, record, async () => ({ ok: true, why: '' }));
    expect(out).toEqual({ ok: true, why: '' });
    expect(record).not.toHaveBeenCalled();
  });

  it('the uploader: a save that worked stays a success even if its record fails', async () => {
    const out = await withRecord(true, async () => { throw new Error('db down'); }, async () => ({ ok: true, why: '' }));
    expect(out).toEqual({ ok: true, why: '' });
  });

  it('the uploader: nothing is recorded for a change that failed', async () => {
    const record = vi.fn(async () => 'r1');
    await withRecord(true, record, async () => ({ ok: false, why: 'refused' }));
    expect(record).not.toHaveBeenCalled();
  });
});

describe('setItemVisibility (the Manage page choice)', () => {
  type Row = { id: string; visibility: string; state: string; darkenedAt: Date | null; createdById: string | null };
  function tx(row: Row | null, role: string | null) {
    const updateMany = vi.fn(async (_q: { where: unknown; data: unknown }) => ({ count: 1 }));
    const create = vi.fn(async (_q: { data: Record<string, unknown> }) => ({}));
    const inner = {
      $queryRaw: vi.fn(async () => []),
      item: { findUnique: vi.fn(async () => row), updateMany },
      user: { findUnique: vi.fn(async () => (role ? { role, email: 's@x.test' } : null)) },
      auditLog: { create },
    };
    const outer = { $transaction: (fn: (t: typeof inner) => unknown) => fn(inner) } as unknown as Db;
    return { db: outer, updateMany, create };
  }
  const row = (v: string, extra: Partial<Row> = {}): Row => ({ id: 'i1', visibility: v, state: 'active', darkenedAt: null, createdById: 'alice', ...extra });

  it.each([
    ['public', 'unlisted'],
    ['unlisted', 'private'],
    ['private', 'public'],
    ['private', 'unlisted'],
  ])('lets the uploader go from %s to %s, with no staff record', async (from, to) => {
    const t = tx(row(from), null);
    expect(await setItemVisibility('alice', 'book', to as 'public', t.db)).toEqual({ ok: true, from, to, changed: true });
    expect(t.updateMany.mock.calls[0]![0]).toEqual({ where: { id: 'i1', visibility: from, darkenedAt: null }, data: { visibility: to } });
    expect(t.create).not.toHaveBeenCalled();
  });

  it('does nothing when it already has that visibility', async () => {
    const t = tx(row('unlisted'), null);
    expect(await setItemVisibility('alice', 'book', 'unlisted', t.db)).toMatchObject({ ok: true, changed: false });
    expect(t.updateMany).not.toHaveBeenCalled();
  });

  it('lets a moderator make someone else’s item less visible, recorded under their name', async () => {
    const t = tx(row('public'), 'moderator');
    expect(await setItemVisibility('mod', 'book', 'unlisted', t.db)).toMatchObject({ ok: true, changed: true });
    expect(t.create.mock.calls[0]![0].data).toMatchObject({ actor: 'mod', action: 'item.visibility.staff', target: 'book' });
  });

  it('keeps making it more visible to the uploader, owners and administrators', async () => {
    const mod = tx(row('private'), 'moderator');
    expect(await setItemVisibility('mod', 'book', 'unlisted', mod.db)).toMatchObject({ ok: false, status: 403 });
    expect(mod.updateMany).not.toHaveBeenCalled();
    const admin = tx(row('private'), 'admin');
    expect(await setItemVisibility('adm', 'book', 'public', admin.db)).toMatchObject({ ok: true, changed: true });
    expect(admin.create).toHaveBeenCalled();
  });

  it('reads someone else’s item as missing for an ordinary member, and refuses a darkened or unfinished one', async () => {
    expect(await setItemVisibility('bob', 'book', 'private', tx(row('public'), 'uploader').db)).toMatchObject({ status: 404 });
    expect(await setItemVisibility('bob', 'nope', 'private', tx(null, 'admin').db)).toMatchObject({ status: 404 });
    expect(await setItemVisibility('alice', 'book', 'public', tx(row('private', { darkenedAt: new Date() }), null).db)).toMatchObject({ status: 451 });
    expect(await setItemVisibility('alice', 'book', 'public', tx(row('private', { state: 'pending' }), null).db)).toMatchObject({ status: 409 });
  });
});
