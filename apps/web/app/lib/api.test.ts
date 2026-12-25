import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// Mock the keypair recovery seam so the bridge runs with NO database / NO argon2 / NO IA_AUTH_SECRET.
// `recoverActiveSecret` is the ONLY credential source the owner-aware read uses; stand it in here and
// drive the ITEMS engine with a stubbed `fetch`. `lowAuthHeader` (from ./ias3-upload) is left REAL so
// these tests also lock the exact `LOW access:secret` header the engine is handed.
vi.mock('./keypair', () => ({ recoverActiveSecret: vi.fn() }));

import { recoverActiveSecret } from './keypair';
import {
  fetchItem,
  fetchItemForViewer,
  fetchMyItems,
  fetchSearch,
  fetchUploads,
  replayBaseUrl,
  replayFrameSrc,
} from './api';

const recoverMock = recoverActiveSecret as unknown as Mock;

const OWNER_ID = 'user-owner';
const OWNER_CREDS = { accessKey: 'OWNERACCESS', secret: 'ownersecret' };
/** The header the engine must see for the owner's own keypair (built by the REAL lowAuthHeader). */
const OWNER_AUTH = 'LOW OWNERACCESS:ownersecret';

/** A full /metadata serialization (the engine's "authorized read" body). */
function body(identifier: string): string {
  return JSON.stringify({
    metadata: { identifier, title: 'Secret Report', mediatype: 'texts' },
    files: [{ name: 'report.pdf', source: 'original', size: '1024' }],
    created: 1_700_000_000,
  });
}
const EMPTY = () => new Response('{}', { status: 200 });
const SERVE = (id: string) => new Response(body(id), { status: 200 });
const DARK = () => new Response('{}', { status: 451 });

/** Per-identifier engine behaviour, as a function of the Authorization header presented. */
type EngineFn = (auth: string | undefined) => Response;
let engine: Record<string, EngineFn> = {};

function authOf(init?: { headers?: Record<string, string> }): string | undefined {
  return init?.headers?.authorization;
}

function installEngine(): Mock {
  const fn = vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
    const m = /\/metadata\/([^/?]+)/.exec(url);
    const id = m ? decodeURIComponent(m[1]!) : '';
    return (engine[id] ?? EMPTY)(authOf(init));
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

/** The Authorization header the engine saw on a given recorded fetch call (undefined = anonymous). */
function authAt(fetchMock: Mock, call: number): string | undefined {
  return (fetchMock.mock.calls[call]?.[1] as { headers?: Record<string, string> } | undefined)
    ?.headers?.authorization;
}

beforeEach(() => {
  recoverMock.mockReset();
  engine = {
    // public: the engine serves it to EVERYONE, auth or not.
    pub: () => SERVE('pub'),
    // private, owned by OWNER_ID: served only when the owner's own keypair is presented, else `{}`.
    priv: (auth) => (auth === OWNER_AUTH ? SERVE('priv') : EMPTY()),
    // darkened PUBLIC: 451 to everyone (anonymous included — canReadItem(public) is always true).
    darkpub: () => DARK(),
    // darkened PRIVATE, owned by OWNER_ID: `{}` anonymously (no leak that it exists), 451 to its owner.
    darkpriv: (auth) => (auth === OWNER_AUTH ? DARK() : EMPTY()),
  };
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchItem — optional ias3 authorization header', () => {
  it('reads anonymously (no Authorization header) by default', async () => {
    const fetchMock = installEngine();
    await fetchItem('pub');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(authAt(fetchMock, 0)).toBeUndefined();
  });

  it('attaches the supplied LOW header verbatim when given one', async () => {
    const fetchMock = installEngine();
    await fetchItem('priv', OWNER_AUTH);
    expect(authAt(fetchMock, 0)).toBe(OWNER_AUTH);
  });
});

describe('fetchItemForViewer — session→api READ bridge', () => {
  it('public item: resolves on the anonymous read, never touches the keypair (even when signed in)', async () => {
    const fetchMock = installEngine();
    const item = await fetchItemForViewer('pub', OWNER_ID);
    expect(item.found).toBe(true);
    // One anonymous fetch; no retry, no secret decrypt.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(authAt(fetchMock, 0)).toBeUndefined();
    expect(recoverMock).not.toHaveBeenCalled();
  });

  it('owner viewing their OWN private item: retries with their keypair and sees the real item', async () => {
    recoverMock.mockResolvedValue(OWNER_CREDS);
    const fetchMock = installEngine();
    const item = await fetchItemForViewer('priv', OWNER_ID);
    expect(item.found).toBe(true);
    expect(item.metadata?.title).toBe('Secret Report');
    // Anonymous read first (`{}`), then exactly one authed retry carrying the owner's own LOW header.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(authAt(fetchMock, 0)).toBeUndefined();
    expect(authAt(fetchMock, 1)).toBe(OWNER_AUTH);
    expect(recoverMock).toHaveBeenCalledWith(OWNER_ID);
  });

  it('signed-in NON-owner viewing someone else’s private item: still not found (engine returns {})', async () => {
    // The non-owner's OWN keypair is presented; the engine refuses (ownership mismatch) → `{}`.
    recoverMock.mockResolvedValue({ accessKey: 'OTHERACCESS', secret: 'othersecret' });
    const fetchMock = installEngine();
    const item = await fetchItemForViewer('priv', 'user-other');
    expect(item.found).toBe(false);
    expect(item.metadata).toEqual({});
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(authAt(fetchMock, 1)).toBe('LOW OTHERACCESS:othersecret');
  });

  it('anonymous viewer: single anonymous read, no keypair recovery, not found for a private item', async () => {
    const fetchMock = installEngine();
    const item = await fetchItemForViewer('priv', undefined);
    expect(item.found).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(authAt(fetchMock, 0)).toBeUndefined();
    expect(recoverMock).not.toHaveBeenCalled();
  });

  it('public item unchanged for an anonymous viewer', async () => {
    const fetchMock = installEngine();
    const item = await fetchItemForViewer('pub', undefined);
    expect(item.found).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('darkened PUBLIC item: 451 tombstone on the anonymous read, no owner-auth retry', async () => {
    recoverMock.mockResolvedValue(OWNER_CREDS);
    const fetchMock = installEngine();
    const item = await fetchItemForViewer('darkpub', OWNER_ID);
    expect(item.darkened).toBe(true);
    expect(item.found).toBe(false);
    // Darkened surfaced anonymously → no retry, keypair never decrypted.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(recoverMock).not.toHaveBeenCalled();
  });

  it('darkened PRIVATE item, owner: retry surfaces the 451 tombstone (owner-auth never bypasses it)', async () => {
    recoverMock.mockResolvedValue(OWNER_CREDS);
    const fetchMock = installEngine();
    const item = await fetchItemForViewer('darkpriv', OWNER_ID);
    expect(item.darkened).toBe(true);
    expect(item.found).toBe(false);
    // Anonymous `{}` then an authed retry that returns 451 → tombstone wins.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(authAt(fetchMock, 1)).toBe(OWNER_AUTH);
  });

  it('signed-in viewer with NO active keypair (unverified): falls back to the anonymous not-found, no retry', async () => {
    recoverMock.mockResolvedValue(null);
    const fetchMock = installEngine();
    const item = await fetchItemForViewer('priv', OWNER_ID);
    expect(item.found).toBe(false);
    // Anonymous read happened; the retry never fired because there was no header to present.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(recoverMock).toHaveBeenCalledWith(OWNER_ID);
  });

  it('does not retry on a transport error even when signed in (owner-auth can’t fix an unreachable engine)', async () => {
    recoverMock.mockResolvedValue(OWNER_CREDS);
    const fetchMock = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    vi.stubGlobal('fetch', fetchMock);
    const item = await fetchItemForViewer('priv', OWNER_ID);
    expect(item.found).toBe(false);
    expect(item.error).toBe('ITEMS engine unreachable');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(recoverMock).not.toHaveBeenCalled();
  });
});

describe('fetchMyItems — authed owner uploads feed', () => {
  /** The engine's my-items body (an OwnedItemDoc[] under `items`). */
  const MY_ITEMS = JSON.stringify({
    items: [
      { identifier: 'a-pub', title: 'Pub', mediatype: 'texts', visibility: 'public', state: 'active', darkened: false, views: 2, favorites: 1, downloads: 7 },
      { identifier: 'a-priv', title: 'Priv', mediatype: 'image', visibility: 'private', state: 'active', darkened: false, views: 0, favorites: 0 },
      { identifier: 'a-dark', title: 'Dark', mediatype: 'texts', visibility: 'public', state: 'active', darkened: true, views: 0, favorites: 0 },
    ],
  });

  it('presents the owner’s OWN keypair and parses the owned-item docs', async () => {
    recoverMock.mockResolvedValue(OWNER_CREDS);
    const fetchMock = vi.fn(
      async (_url: string, _init?: { headers?: Record<string, string> }) =>
        new Response(MY_ITEMS, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const items = await fetchMyItems(OWNER_ID);
    expect(recoverMock).toHaveBeenCalledWith(OWNER_ID);
    // The one request hit /services/my-items carrying the owner's own LOW header.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/services/my-items');
    expect(authAt(fetchMock, 0)).toBe(OWNER_AUTH);
    expect(items.map((d) => d.identifier)).toEqual(['a-pub', 'a-priv', 'a-dark']);
    expect(items[0]).toMatchObject({ visibility: 'public', state: 'active', darkened: false, views: 2, downloads: 7 });
    expect(items[1]).toMatchObject({ visibility: 'private', darkened: false });
    expect(items[2]).toMatchObject({ darkened: true });
  });

  it('maps the optional facet fields (arrays + year) onto the owned docs', async () => {
    recoverMock.mockResolvedValue(OWNER_CREDS);
    const feed = JSON.stringify({
      items: [
        {
          identifier: 'a',
          title: 'A',
          mediatype: 'texts',
          visibility: 'public',
          state: 'active',
          darkened: false,
          subject: ['sf'],
          creator: ['Wells'],
          collection: ['texts'],
          language: ['eng'],
          year: 1895,
          addeddate: '2024-11-28T00:00:00.000Z',
        },
        { identifier: 'b', title: 'B', mediatype: 'image', visibility: 'private', state: 'active', darkened: false },
      ],
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(feed, { status: 200 })));
    const items = await fetchMyItems(OWNER_ID);
    expect(items[0]).toMatchObject({
      subject: ['sf'],
      creator: ['Wells'],
      collection: ['texts'],
      language: ['eng'],
      year: 1895,
      addeddate: '2024-11-28T00:00:00.000Z',
    });
    // An item with no facet metadata carries none of the facet keys.
    expect(items[1]).not.toHaveProperty('subject');
    expect(items[1]).not.toHaveProperty('year');
    // ...and no addeddate (the engine omits it there).
    expect(items[1].addeddate).toBeUndefined();
  });

  it('an unverified owner (no active key) returns [] WITHOUT any engine call', async () => {
    recoverMock.mockResolvedValue(null);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await fetchMyItems(OWNER_ID)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an empty userId returns [] without recovering any key', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await fetchMyItems('')).toEqual([]);
    expect(recoverMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a non-OK engine response degrades to []', async () => {
    recoverMock.mockResolvedValue(OWNER_CREDS);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
    expect(await fetchMyItems(OWNER_ID)).toEqual([]);
  });

  it('a transport error degrades to [] (never throws into the render)', async () => {
    recoverMock.mockResolvedValue(OWNER_CREDS);
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }));
    expect(await fetchMyItems(OWNER_ID)).toEqual([]);
  });

  it('a key-recovery failure degrades to [] WITHOUT any engine call (never rejects into the render)', async () => {
    recoverMock.mockRejectedValue(new Error('db down'));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await fetchMyItems(OWNER_ID)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('coerces unknown/garbage field values to safe defaults', async () => {
    recoverMock.mockResolvedValue(OWNER_CREDS);
    const junk = JSON.stringify({
      items: [{ identifier: 'x', visibility: 'bogus', state: 42, darkened: 'yes' }],
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(junk, { status: 200 })));
    const items = await fetchMyItems(OWNER_ID);
    expect(items[0]).toMatchObject({
      identifier: 'x',
      title: 'x', // falls back to the identifier
      mediatype: 'data', // default
      visibility: 'public', // unknown → public
      state: 'active', // non-string → active
      darkened: false, // non-true → false
    });
  });
});

describe('fetchSearch / fetchUploads — profile facet projection', () => {
  function stubResponse(docs: Record<string, unknown>[]): Mock {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ response: { numFound: docs.length, docs } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('requests the facet fl fields and maps multivalued arrays + a numeric year', async () => {
    const fetchMock = stubResponse([
      {
        identifier: 'book',
        title: 'Book',
        mediatype: 'texts',
        views: 1,
        favorites: 0,
        downloads: 3,
        subject: ['sf', 'classic'],
        creator: ['Wells'],
        collection: ['texts'],
        language: ['eng'],
        year: 1895,
        addeddate: '2024-11-28T00:00:00.000Z',
      },
    ]);
    const res = await fetchSearch('uploader:u', '');
    // The request asked for the facet fields via fl[] (url-encoded `fl[]=subject`).
    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toContain('fl%5B%5D=subject');
    expect(url).toContain('fl%5B%5D=year');
    expect(url).toContain('fl%5B%5D=addeddate');
    const d = res.docs[0]!;
    expect(d.subject).toEqual(['sf', 'classic']);
    expect(d.creator).toEqual(['Wells']);
    expect(d.collection).toEqual(['texts']);
    expect(d.language).toEqual(['eng']);
    expect(d.year).toBe(1895);
    expect(d.addeddate).toBe('2024-11-28T00:00:00.000Z');
  });

  it('tolerates a scalar facet value (single-value Solr field) and a stringified year', async () => {
    stubResponse([{ identifier: 'x', title: 'X', mediatype: 'image', subject: 'solo', year: '1970' }]);
    const d = (await fetchSearch('', '')).docs[0]!;
    expect(d.subject).toEqual(['solo']);
    expect(d.year).toBe(1970);
  });

  it('omits facet fields entirely when the doc has none (so the client hides empty facets)', async () => {
    stubResponse([{ identifier: 'y', title: 'Y', mediatype: 'data' }]);
    const d = (await fetchSearch('', '')).docs[0]!;
    expect(d).not.toHaveProperty('subject');
    expect(d).not.toHaveProperty('year');
    expect(d).not.toHaveProperty('language');
  });

  it('fetchUploads loads the full upload set (rows=1000) for complete facet counts', async () => {
    const fetchMock = stubResponse([]);
    await fetchUploads('user-ada');
    expect(String(fetchMock.mock.calls[0]![0])).toContain('rows=1000');
  });
});

describe('replay origin URL builders (A-S4 frame shell)', () => {
  it('replayBaseUrl is an absolute origin with no trailing slash', () => {
    expect(replayBaseUrl()).toMatch(/^https?:\/\//);
    expect(replayBaseUrl()).not.toMatch(/\/$/);
  });

  it('replayFrameSrc targets the replay origin with the mp_ (rewritten) modifier, scheme preserved', () => {
    const src = replayFrameSrc('20260102030405', 'https://example-archive.test/');
    expect(src).toBe(`${replayBaseUrl()}/web/20260102030405mp_/https://example-archive.test/`);
    // pywb's replay path keeps the archived URL's own scheme; the modifier rides on the timestamp.
    expect(src).toContain('20260102030405mp_/https://');
  });
});
