import { describe, expect, it } from 'vitest';
import {
  IaAccountNotFoundError,
  accountUploadsUrl,
  cutShortSentence,
  listAccountUploads,
  parseAccountHandle,
} from './iaAccount.js';
import { IaRateLimitedError } from './iaImport.js';

/** One page of an account's uploads, shaped as archive.org answers. */
function uploadsPage(total: number, hits: Array<{ identifier: string; mediatype?: string; item_size?: number }>): string {
  return JSON.stringify({
    response: {
      header: { succeeded: true },
      body: {
        page_elements: {
          uploads: {
            hits: {
              total,
              returned: hits.length,
              hits: hits.map((h) => ({
                hit_type: 'item',
                fields: { identifier: h.identifier, mediatype: h.mediatype ?? 'texts', item_size: h.item_size ?? 100 },
              })),
            },
            aggregations: [],
          },
        },
      },
    },
  });
}

const NO_ACCOUNT = JSON.stringify({
  response: {
    header: { succeeded: false },
    body: { account_extra_info: [] },
    error: { message: 'backend_request account_extra_info: could not fetch an account with user item identifier @nobody' },
  },
});

/** A fake archive.org that serves `all` in pages and records what it was asked. */
function fakeList(all: Array<{ identifier: string; mediatype?: string; item_size?: number }>, total = all.length) {
  const asked: URL[] = [];
  const fetchImpl = (async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    asked.push(url);
    const size = Number(url.searchParams.get('hits_per_page'));
    const page = Number(url.searchParams.get('page'));
    return new Response(uploadsPage(total, all.slice((page - 1) * size, page * size)));
  }) as unknown as typeof fetch;
  return { fetchImpl, asked };
}
const noSleep = async () => undefined;
const names = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ identifier: `item-${String(from + i).padStart(4, '0')}` }));

describe('an archive.org account, as typed', () => {
  it('accepts the profile link and @name', () => {
    for (const ok of [
      '@some_one', ' @some_one ', 'archive.org/details/@some_one', 'https://archive.org/details/@some_one',
      'http://www.archive.org/details/@some_one', 'https://archive.org/details/@some_one?tab=uploads',
      'https://archive.org/details/@some_one/uploads', 'https://archive.org/details/%40some_one', 'HTTPS://ARCHIVE.ORG/details/@some_one',
    ]) {
      expect(parseAccountHandle(ok), ok).toBe('some_one');
    }
    expect(parseAccountHandle('@Mixed.Case-9')).toBe('Mixed.Case-9');
  });

  it('refuses everything else', () => {
    for (const bad of [
      '', '@', 'some_one', 'archive.org/details/some-item', '@has space', '@a/b', '@a?x=1', '@a#b', '@../etc', '@-lead',
      '@a%2Fb', 'https://evil.example/details/@some_one', 'https://archive.org.evil.example/details/@some_one',
      'https://evil.example/?archive.org/details/@some_one', 'https://archive.org@evil.example/details/@some_one',
      'https://archive.org/download/@some_one', '@@double', `@${'a'.repeat(101)}`, '@a\n@b', '@ä', 'https://archive.org/details/%ZZ',
      null, 42, undefined,
    ]) {
      expect(parseAccountHandle(bad), String(bad)).toBeNull();
    }
  });

  it('the name only ever lands in the query of an archive.org address', () => {
    const u = new URL(accountUploadsUrl('some_one', 3, 50));
    expect(u.origin).toBe('https://archive.org');
    expect(u.pathname).toBe('/services/search/beta/page_production/');
    expect(u.searchParams.get('page_target')).toBe('@some_one');
    expect(u.searchParams.get('page_elements')).toBe('["uploads"]');
    expect(u.searchParams.get('page')).toBe('3');
    expect(() => accountUploadsUrl('a&page_target=@other', 1)).toThrow();
    expect(() => accountUploadsUrl('x/../../y', 1)).toThrow();
  });
});

describe('listing what an account uploaded', () => {
  it('reads every page, each upload once, collections left out', async () => {
    const all = [...names(5), { identifier: 'my-collection', mediatype: 'collection' }, ...names(3, 5), { identifier: 'item-0001' }];
    const { fetchImpl, asked } = fakeList(all, 9); // 9 distinct entries; the repeat is the list moving
    const got = await listAccountUploads('some_one', { fetchImpl, sleep: noSleep, pageSize: 4, limit: 40 });
    expect(got.uploads.map((u) => u.identifier)).toEqual(names(8).map((n) => n.identifier));
    expect(got).toMatchObject({ total: 9, collectionsLeftOut: 1, cutShort: null });
    expect(asked.map((u) => u.searchParams.get('page'))).toEqual(['1', '2', '3']);
    expect(asked.every((u) => u.hostname === 'archive.org' && u.searchParams.get('page_target') === '@some_one')).toBe(true);
    expect(got.uploads[0]).toEqual({ identifier: 'item-0000', mediatype: 'texts', itemSize: 100 });
  });

  it('an account with nothing uploaded is an empty, whole list', async () => {
    const { fetchImpl, asked } = fakeList([]);
    expect(await listAccountUploads('some_one', { fetchImpl, sleep: noSleep })).toMatchObject({ uploads: [], total: 0, cutShort: null });
    expect(asked).toHaveLength(1);
  });

  it('says so when archive.org has no such account', async () => {
    const fetchImpl = (async () => new Response(NO_ACCOUNT, { status: 400 })) as unknown as typeof fetch;
    await expect(listAccountUploads('nobody', { fetchImpl, sleep: noSleep })).rejects.toBeInstanceOf(IaAccountNotFoundError);
    // any other refusal is not mistaken for "no such account"
    const other = (async () => new Response(JSON.stringify({ response: { error: { message: 'Invalid request' } } }), { status: 400 })) as unknown as typeof fetch;
    await expect(listAccountUploads('nobody', { fetchImpl: other, sleep: noSleep })).rejects.not.toBeInstanceOf(IaAccountNotFoundError);
  });

  it('a "slow down" makes the listing wait, then it carries on and is whole', async () => {
    const inner = fakeList(names(6));
    let n = 0;
    const waits: number[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      n += 1;
      // the first page and the second are each refused once
      if (n === 1 || n === 3) return new Response('slow', { status: 429, headers: { 'retry-after': '7' } });
      return inner.fetchImpl(input);
    }) as unknown as typeof fetch;
    const slowDowns: number[] = [];
    const got = await listAccountUploads('some_one', {
      fetchImpl, pageSize: 3, limit: 30, patienceMs: 60_000,
      sleep: async (ms) => void waits.push(ms),
      onSlowDown: (ms) => slowDowns.push(ms),
    });
    expect(got.cutShort).toBeNull();
    expect(got.uploads).toHaveLength(6);
    expect(slowDowns).toEqual([7000, 7000]);
    expect(waits).toContain(7000);
    expect(inner.asked.map((u) => u.searchParams.get('page'))).toEqual(['1', '2']);
  });

  it('rate limited for good after the first page: what was listed is kept and the list is marked cut short', async () => {
    const inner = fakeList(names(9));
    let n = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      n += 1;
      return n === 1 ? inner.fetchImpl(input) : new Response('slow', { status: 503 });
    }) as unknown as typeof fetch;
    const got = await listAccountUploads('some_one', { fetchImpl, sleep: noSleep, pageSize: 3, limit: 30, patienceMs: 30_000 });
    expect(got.uploads).toHaveLength(3);
    expect(got.cutShort).toBe('slow-down');
    expect(cutShortSentence(got)).toMatch(/slow down.*some uploads were not looked at/);
    expect(n).toBeLessThan(20); // bounded patience: it stops asking
  });

  it('rate limited for good before anything arrived: it fails instead of pretending the account is empty', async () => {
    const fetchImpl = (async () => new Response('slow', { status: 429 })) as unknown as typeof fetch;
    await expect(
      listAccountUploads('some_one', { fetchImpl, sleep: noSleep, patienceMs: 30_000 }),
    ).rejects.toBeInstanceOf(IaRateLimitedError);
  });

  it('more uploads than archive.org lists at once: cut short, and said so', async () => {
    const { fetchImpl, asked } = fakeList(names(50), 50);
    const got = await listAccountUploads('some_one', { fetchImpl, sleep: noSleep, pageSize: 5, limit: 20 });
    expect(got.uploads).toHaveLength(20);
    expect(got.cutShort).toBe('too-many');
    expect(asked).toHaveLength(4); // never asks past the ceiling
    expect(cutShortSentence(got)).toMatch(/only the newest/);
  });

  it('a list that ends before its promised total, or breaks off, is cut short too', async () => {
    const short = fakeList(names(4), 10);
    expect((await listAccountUploads('some_one', { fetchImpl: short.fetchImpl, sleep: noSleep, pageSize: 3, limit: 30 })).cutShort).toBe('ended-early');
    const inner = fakeList(names(9));
    let n = 0;
    const broken = (async (input: string | URL | Request) => {
      n += 1;
      return n === 1 ? inner.fetchImpl(input) : new Response('not json at all');
    }) as unknown as typeof fetch;
    const got = await listAccountUploads('some_one', { fetchImpl: broken, sleep: noSleep, pageSize: 3, limit: 30 });
    expect(got).toMatchObject({ cutShort: 'broke-off' });
    expect(got.uploads).toHaveLength(3);
  });

  it('never follows archive.org to another host', async () => {
    const hosts: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      hosts.push(new URL(String(input)).hostname);
      return new Response('', { status: 302, headers: { location: 'https://evil.example/list' } });
    }) as unknown as typeof fetch;
    await expect(listAccountUploads('some_one', { fetchImpl, sleep: noSleep })).rejects.toThrow(/non-archive\.org/);
    expect(hosts).toEqual(['archive.org']);
  });
});
