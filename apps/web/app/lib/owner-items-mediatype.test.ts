import { describe, expect, it, vi } from 'vitest';
import type { Db } from '@ia-foss/db';
import { setItemMediatype } from './owner-items';

/** A fake database holding one item and the people who may look at it. */
function fakeDb(item: Record<string, unknown> | null, roles: Record<string, string | null> = {}) {
  const update = vi.fn().mockResolvedValue({});
  const audit = vi.fn().mockResolvedValue({});
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    item: { findUnique: vi.fn().mockResolvedValue(item), update },
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id in roles ? { role: roles[where.id], email: `${where.id}@example.test` } : null,
      ),
    },
    auditLog: { create: audit },
  };
  const db = { $transaction: (fn: (t: typeof tx) => unknown) => fn(tx) } as unknown as Db;
  return { db, update, audit };
}

const base = { id: 'i1', mediatype: 'data', mediatypeGuessed: true, state: 'active', darkenedAt: null, createdById: 'owner' };

describe('setItemMediatype', () => {
  it('the uploader files their item as video; it is recorded and no longer guessed', async () => {
    const { db, update, audit } = fakeDb(base);
    expect(await setItemMediatype('owner', 'x', 'movies', db)).toEqual({ ok: true, from: 'data', to: 'movies', changed: true });
    expect(update).toHaveBeenCalledWith({ where: { id: 'i1' }, data: { mediatype: 'movies', mediatypeGuessed: false } });
    expect(audit.mock.calls[0]![0].data).toMatchObject({ actor: 'owner', action: 'item.mediatype', target: 'x', detail: { from: 'data', to: 'movies' } });
  });

  it('staff may change anyone’s item, and the record names them', async () => {
    const { db, audit } = fakeDb(base, { mod: 'moderator' });
    expect((await setItemMediatype('mod', 'x', 'audio', db)).ok).toBe(true);
    expect(audit.mock.calls[0]![0].data.detail).toMatchObject({ staff: true, role: 'moderator', uploader: 'owner' });
  });

  it('someone else reads as not found and changes nothing', async () => {
    const { db, update } = fakeDb(base, { stranger: null });
    expect(await setItemMediatype('stranger', 'x', 'audio', db)).toMatchObject({ ok: false, status: 404 });
    expect(update).not.toHaveBeenCalled();
  });

  it('keeping the guessed kind stops the guessing, without a history line', async () => {
    const { db, update, audit } = fakeDb(base);
    expect(await setItemMediatype('owner', 'x', 'data', db)).toEqual({ ok: true, from: 'data', to: 'data', changed: false });
    expect(update).toHaveBeenCalledWith({ where: { id: 'i1' }, data: { mediatype: 'data', mediatypeGuessed: false } });
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuses a collection, an item made unavailable, and one that is not ready', async () => {
    expect(await setItemMediatype('owner', 'x', 'texts', fakeDb({ ...base, mediatype: 'collection' }).db)).toMatchObject({ status: 409 });
    expect(await setItemMediatype('owner', 'x', 'texts', fakeDb({ ...base, darkenedAt: new Date() }).db)).toMatchObject({ status: 451 });
    expect(await setItemMediatype('owner', 'x', 'texts', fakeDb({ ...base, state: 'draft' }).db)).toMatchObject({ status: 409 });
  });
});
