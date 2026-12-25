import { describe, expect, it } from 'vitest';
import { InMemoryItemRepository } from '../repo/memory.js';
import { recordCollections } from './collectionRecords.js';

function archive(docs: Record<string, unknown>): { fetchImpl: typeof fetch; asked: string[] } {
  const asked: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const id = decodeURIComponent(url.pathname.replace('/metadata/', ''));
    asked.push(id);
    const doc = docs[id];
    return new Response(JSON.stringify(doc ?? {}), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetchImpl, asked };
}

const collection = (identifier: string, title: string, extra: Record<string, unknown> = {}) => ({
  metadata: { identifier, mediatype: 'collection', title, description: `About ${title}`, uploader: 'someone@example.org', ...extra },
  files: [{ name: '__ia_thumb.jpg', source: 'original' }],
});

const opts = { createdById: 'user-1', visibility: 'public' as const, sleep: async () => {} };

describe('recordCollections', () => {
  it('records a missing collection with its title and description, and nothing else of it', async () => {
    const repo = new InMemoryItemRepository();
    const { fetchImpl } = archive({ hifidelity: collection('hifidelity', 'The High Fidelity Emporium', { collection: ['audio'] }) });
    expect(await recordCollections(repo, ['hifidelity'], { ...opts, fetchImpl })).toEqual(['hifidelity']);
    const item = await repo.getItem('hifidelity');
    expect(item?.mediatype).toBe('collection');
    expect(item?.createdById).toBe('user-1');
    expect(item?.metadata['title']).toEqual(['The High Fidelity Emporium']);
    expect(item?.metadata['description']).toEqual(['About The High Fidelity Emporium']);
    expect(item?.metadata['x-archive-source-identifier']).toEqual(['hifidelity']);
    expect(item?.metadata['uploader']).toBeUndefined();
    expect(item?.metadata['collection']).toBeUndefined();
    expect([...(item?.files?.values() ?? [])]).toEqual([]);
  });

  it('leaves a collection that is already here alone, and does not ask archive.org about it', async () => {
    const repo = new InMemoryItemRepository();
    await repo.ensureItem({ identifier: 'mine', mediatype: 'collection', createdById: 'user-2', visibility: 'private', metadata: { title: ['Mine'] }, createIfAbsent: true });
    const { fetchImpl, asked } = archive({ mine: collection('mine', 'Theirs') });
    expect(await recordCollections(repo, ['mine'], { ...opts, fetchImpl })).toEqual([]);
    expect(asked).toEqual([]);
    const item = await repo.getItem('mine');
    expect(item?.metadata['title']).toEqual(['Mine']);
    expect(item?.visibility).toBe('private');
    expect(item?.createdById).toBe('user-2');
  });

  it('skips what is not a collection there, what is missing, odd names and reserved names', async () => {
    const repo = new InMemoryItemRepository();
    const { fetchImpl, asked } = archive({
      'an-album': { metadata: { identifier: 'an-album', mediatype: 'audio', title: 'An album' } },
      other: collection('something-else', 'Mismatch'),
      admin: collection('admin', 'Admin'),
    });
    const made = await recordCollections(repo, ['an-album', 'gone', 'other', '../x', 'ab', 'admin', 'an-album'], {
      ...opts,
      fetchImpl,
      reserved: new Set(['admin']),
    });
    expect(made).toEqual([]);
    expect(asked).toEqual(['an-album', 'gone', 'other']);
    for (const id of ['an-album', 'gone', 'other', 'admin']) expect(await repo.getItem(id)).toBeNull();
  });

  it('gives the record the visibility of the import, and carries on past a failure', async () => {
    const repo = new InMemoryItemRepository();
    let n = 0;
    const base = archive({ b: collection('bbb', 'B'), bbb: collection('bbb', 'B') });
    const fetchImpl = (async (input: RequestInfo | URL) => {
      n += 1;
      if (n === 1) throw new Error('network');
      return base.fetchImpl(input);
    }) as typeof fetch;
    const made = await recordCollections(repo, ['aaa', 'bbb'], { ...opts, visibility: 'private', fetchImpl });
    expect(made).toEqual(['bbb']);
    expect((await repo.getItem('bbb'))?.visibility).toBe('private');
  });

  it('never touches a collection that appears while archive.org is being asked, even the same account\'s', async () => {
    const repo = new InMemoryItemRepository();
    const base = archive({ racing: collection('racing', 'From archive.org') });
    const fetchImpl = (async (input: RequestInfo | URL) => {
      await repo.ensureItem({ identifier: 'racing', mediatype: 'collection', createdById: 'user-1', visibility: 'private', metadata: { title: ['Made meanwhile'] }, createIfAbsent: true });
      return base.fetchImpl(input);
    }) as typeof fetch;
    expect(await recordCollections(repo, ['racing'], { ...opts, fetchImpl })).toEqual([]);
    const item = await repo.getItem('racing');
    expect(item?.visibility).toBe('private');
    expect(item?.metadata['title']).toEqual(['Made meanwhile']);
    expect(item?.metadata['x-archive-source']).toBeUndefined();
  });

  it('writes nothing once stopped', async () => {
    const repo = new InMemoryItemRepository();
    const stop = new AbortController();
    const base = archive({ aaa: collection('aaa', 'A') });
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const res = await base.fetchImpl(input);
      stop.abort();
      return res;
    }) as typeof fetch;
    expect(await recordCollections(repo, ['aaa'], { ...opts, fetchImpl, signal: stop.signal })).toEqual([]);
    expect(await repo.getItem('aaa')).toBeNull();
  });

  it('stops at twelve', async () => {
    const repo = new InMemoryItemRepository();
    const ids = Array.from({ length: 20 }, (_, i) => `coll-${String(i).padStart(2, '0')}`);
    const { fetchImpl, asked } = archive(Object.fromEntries(ids.map((id) => [id, collection(id, id)])));
    expect((await recordCollections(repo, ids, { ...opts, fetchImpl })).length).toBe(12);
    expect(asked.length).toBe(12);
  });
});
