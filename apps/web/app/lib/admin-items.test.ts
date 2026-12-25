import { describe, expect, it, vi } from 'vitest';
import { INTERNAL_CALL_HEADER, internalCallBinding, verifyInternalCall } from '@ia-foss/core';
import { adminItemsCall, changeItemsCollection, checkSelection, MAX_BULK_ITEMS, moveItems } from './admin-items';
import { formatSize } from './format-size';
import { formatStorageSize } from './api';
import { describeAudit } from './audit-view';

const SECRET = 's'.repeat(40);
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('what was chosen', () => {
  it('takes item names, once each', () => {
    expect(checkSelection(['book-one', 'book-two', 'book-one'])).toEqual(['book-one', 'book-two']);
  });
  it('refuses nothing, too many, and things that are not item names', () => {
    expect(checkSelection([])).toBe('Choose at least one item.');
    expect(checkSelection('book-one')).toBe('Choose at least one item.');
    expect(checkSelection(Array.from({ length: MAX_BULK_ITEMS + 1 }, (_, i) => `item-${i}`))).toMatch(/at most 200/);
    for (const bad of [['../x'], [7], ['a b'], [null]]) expect(checkSelection(bad)).toMatch(/no valid name/);
  });
});

describe('sizes for people', () => {
  it('reads the same as the server-side formatter', () => {
    for (const n of [0, 1, 512, 1023, 1024, 1536, 5 * 1024 ** 2, 123 * 1024 ** 3, 3.5 * 1024 ** 4]) {
      expect(formatSize(n)).toBe(formatStorageSize(n));
    }
    expect(formatSize(Number.NaN)).toBe('0 bytes');
  });
});

describe('asking the items service', () => {
  it('signs exactly what it sends', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => json(200, { moved: 1, bytes: '2048', to: { email: 'bob@x.test' } }));
    const body = { actorId: 'a1', toUserId: 'b1', items: [{ identifier: 'book-one', ownerId: 'a2' }] };
    const res = await adminItemsCall('transfer', body, fetchImpl as unknown as typeof fetch, { IA_AUTH_SECRET: SECRET });
    expect(res.status).toBe(200);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toMatch(/\/internal\/admin-items\/transfer$/);
    expect(init!.body).toBe(JSON.stringify(body));
    const header = (init!.headers as Record<string, string>)[INTERNAL_CALL_HEADER];
    const bound = internalCallBinding('POST', '/internal/admin-items/transfer', body);
    expect(verifyInternalCall(header, 'admin-items', SECRET, Date.now(), bound)).toBe(true);
    expect(verifyInternalCall(header, 'import-items', SECRET, Date.now(), bound)).toBe(false);
  });
  it('does nothing without the shared secret', async () => {
    const fetchImpl = vi.fn();
    const res = await adminItemsCall('transfer', {}, fetchImpl as unknown as typeof fetch, {});
    expect(res.status).toBe(503);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('passes on a refusal written for the person, and nothing else', async () => {
    const refusal = { error: 'Nothing was moved, because one item could not be.', refused: [{ identifier: 'book-one', reason: 'This is a collection.' }, { nonsense: 1 }] };
    const known = await adminItemsCall('transfer', {}, (async () => json(409, refusal)) as unknown as typeof fetch, { IA_AUTH_SECRET: SECRET });
    expect(known).toEqual({ status: 409, data: { error: refusal.error, refused: [{ identifier: 'book-one', reason: 'This is a collection.' }] } });
    const crash = await adminItemsCall('transfer', {}, (async () => json(500, { error: { code: 'INTERNAL', message: 'pg: relation …' } })) as unknown as typeof fetch, { IA_AUTH_SECRET: SECRET });
    expect(crash.status).toBe(502);
    expect(JSON.stringify(crash.data)).not.toMatch(/pg|INTERNAL/);
    const down = await adminItemsCall('collection', {}, (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch, { IA_AUTH_SECRET: SECRET });
    expect(down.status).toBe(502);
  });
});

describe('answers for the page', () => {
  it('says how much was moved and to whom', async () => {
    const call = vi.fn(async () => ({ status: 200, data: { moved: 3, bytes: String(5 * 1024 ** 3), to: { id: 'b', email: 'bob@x.test' } } }));
    const res = await moveItems('admin', 'b', [{ identifier: 'book-one', ownerId: 'a' }], call as never);
    expect(res).toEqual({ status: 200, body: { ok: true, moved: 3, size: '5.0 GB', to: 'bob@x.test' } });
    expect(call).toHaveBeenCalledWith('transfer', { actorId: 'admin', toUserId: 'b', items: [{ identifier: 'book-one', ownerId: 'a' }] });
  });
  it('says why nothing was moved', async () => {
    const call = async () => ({ status: 409, data: { error: 'Nothing was moved.', refused: [{ identifier: 'x-item', reason: 'Being imported.' }] } });
    expect(await moveItems('admin', 'b', [], call as never)).toEqual({
      status: 409, body: { ok: false, error: 'Nothing was moved.', refused: [{ identifier: 'x-item', reason: 'Being imported.' }] },
    });
  });
  it('says what happened to each item of a collection change', async () => {
    const call = vi.fn(async () => ({ status: 200, data: { changed: 2, unchanged: 1, refused: [{ identifier: 'gone-item', reason: 'This item does not exist any more.' }], collection: { identifier: 'the-shelf', title: 'The Shelf' } } }));
    const res = await changeItemsCollection('admin', 'the-shelf', 'add', ['a-item', 'b-item'], call as never);
    expect(res.body).toEqual({ ok: true, changed: 2, unchanged: 1, refused: [{ identifier: 'gone-item', reason: 'This item does not exist any more.' }], title: 'The Shelf' });
    expect(call).toHaveBeenCalledWith('collection', { actorId: 'admin', collection: 'the-shelf', action: 'add', identifiers: ['a-item', 'b-item'] });
  });
});

describe('the activity record', () => {
  it('describes moves and collection changes in words', () => {
    expect(describeAudit({ action: 'item.transfer', target: 'book-one', detail: { fromEmail: 'alice@x.test', toEmail: 'bob@x.test' } })).toEqual({
      what: 'moved an item from alice@x.test to bob@x.test', item: 'book-one',
    });
    expect(describeAudit({ action: 'item.transfer', target: 'book-one', detail: { fromEmail: null, toEmail: 'bob@x.test' } }).what).toBe('moved an item from no account to bob@x.test');
    expect(describeAudit({ action: 'item.collection.add', target: 'book-one', detail: { collection: 'the-shelf' } }).what).toBe('added an item to the collection “the-shelf”');
    expect(describeAudit({ action: 'item.collection.remove', target: 'book-one', detail: { collection: 'the-shelf' } }).what).toBe('took an item out of the collection “the-shelf”');
  });
});
