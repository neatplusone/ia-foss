import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// Same seams as the upload proxy's test: no database, no key store, no items service.
vi.mock('../../lib/session', () => ({ getSession: vi.fn() }));
vi.mock('../../lib/keypair', () => ({ recoverActiveSecret: vi.fn() }));

import { getSession } from '../../lib/session';
import { recoverActiveSecret } from '../../lib/keypair';
import { POST } from './route';

const getSessionMock = getSession as unknown as Mock;
const recoverMock = recoverActiveSecret as unknown as Mock;

const APP_URL = 'https://app.example/api/collections';

function makeRequest(
  fields: Record<string, string> = { title: 'Old Radio Shows' },
  opts: { origin?: string; image?: File } = {},
): Request {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  if (opts.image) fd.set('image', opts.image);
  return new Request(APP_URL, {
    method: 'POST',
    body: fd,
    headers: { origin: opts.origin ?? 'https://app.example' },
  });
}

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A stand-in items service. `existing` is what `GET /metadata/{id}` answers with. */
function mockItems(
  opts: { existing?: unknown; putStatus?: number; filePutStatus?: number } = {},
): { calls: Call[] } {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({
        method,
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body,
      });
      const path = new URL(String(url)).pathname;
      if (method === 'GET') {
        return new Response(JSON.stringify(opts.existing ?? {}), { status: 200 });
      }
      if (method === 'POST') return new Response('{"success":true}', { status: 200 });
      const isFile = path.split('/').filter(Boolean).length > 1;
      return new Response('', {
        status: isFile ? (opts.filePutStatus ?? 200) : (opts.putStatus ?? 200),
      });
    }),
  );
  return { calls };
}

beforeEach(() => {
  getSessionMock.mockReset();
  recoverMock.mockReset();
  getSessionMock.mockResolvedValue({ user: { id: 'u1', name: 'Ada', emailVerified: true } });
  recoverMock.mockResolvedValue({ accessKey: 'AK', secret: 'SK' });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('POST /api/collections — who may', () => {
  it('blocks another site', async () => {
    const { calls } = mockItems();
    const res = await POST(makeRequest(undefined, { origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('asks a visitor to sign in', async () => {
    getSessionMock.mockResolvedValue(null);
    const { calls } = mockItems();
    const res = await POST(makeRequest());
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it('asks a member with an unconfirmed email address to confirm it', async () => {
    getSessionMock.mockResolvedValue({ user: { id: 'u1', emailVerified: false } });
    const { calls } = mockItems();
    const res = await POST(makeRequest());
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toMatch(/confirm your email/i);
    expect(calls).toHaveLength(0);
  });
});

describe('POST /api/collections — what is sent', () => {
  it('creates a public collection owned by the member, identifier suggested from the title', async () => {
    const { calls } = mockItems();
    const res = await POST(makeRequest({ title: 'Old Radio Shows', description: 'Shows from the 1940s' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      identifier: 'old-radio-shows',
      detailsUrl: '/details/old-radio-shows',
    });
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'GET /metadata/old-radio-shows',
      'PUT /old-radio-shows',
    ]);
    const put = calls[1]!.headers;
    expect(put.authorization).toBe('LOW AK:SK');
    expect(put['x-archive-meta00-mediatype']).toBe('collection');
    expect(put['x-archive-meta00-title']).toBe('uri(Old%20Radio%20Shows)');
    expect(put['x-archive-meta00-description']).toBe('uri(Shows%20from%20the%201940s)');
    expect(put['x-archive-meta00-uploader']).toBe('Ada');
    expect(put['x-archive-visibility']).toBe('public');
    // A collection is not itself put into any collection.
    expect(Object.keys(put).some((k) => k.endsWith('-collection'))).toBe(false);
  });

  it('uses the identifier the member typed', async () => {
    const { calls } = mockItems();
    const res = await POST(makeRequest({ title: 'Shows', identifier: 'radio_1' }));
    expect(res.status).toBe(200);
    expect(new URL(calls[1]!.url).pathname).toBe('/radio_1');
  });

  it('stores the picture as the one file of the collection', async () => {
    const { calls } = mockItems();
    const image = new File([new Uint8Array([1, 2, 3])], 'My Cover.PNG', { type: 'image/png' });
    const res = await POST(makeRequest({ title: 'Shows', identifier: 'radio_1' }, { image }));
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(3);
    expect(calls[2]!.method).toBe('PUT');
    expect(new URL(calls[2]!.url).pathname).toBe('/radio_1/radio_1.png');
    expect(calls[2]!.headers.authorization).toBe('LOW AK:SK');
  });

  it('sends a long description as an edit after creating the collection', async () => {
    const { calls } = mockItems();
    const description = 'word '.repeat(600).trim();
    const res = await POST(makeRequest({ title: 'Shows', description }));
    expect(res.status).toBe(200);
    expect(Object.keys(calls[1]!.headers).some((k) => k.endsWith('-description'))).toBe(false);
    expect(calls[2]!.method).toBe('POST');
    expect(new URL(calls[2]!.url).pathname).toBe('/metadata/shows');
    const patch = JSON.parse(new URLSearchParams(String(calls[2]!.body)).get('-patch')!);
    expect(patch).toEqual([{ op: 'add', path: '/description', value: description }]);
  });
});

describe('POST /api/collections — refusals', () => {
  it('rejects a missing title and a bad identifier before asking the items service', async () => {
    const { calls } = mockItems();
    expect((await POST(makeRequest({ title: ' ' }))).status).toBe(400);
    expect((await POST(makeRequest({ title: 'Shows', identifier: 'a b' }))).status).toBe(400);
    expect((await POST(makeRequest({ title: 'Shows', identifier: 'admin' }))).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('rejects a file that is not a picture', async () => {
    const { calls } = mockItems();
    const image = new File(['x'], 'notes.txt', { type: 'text/plain' });
    const res = await POST(makeRequest({ title: 'Shows' }, { image }));
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('never turns an existing item into a collection', async () => {
    const { calls } = mockItems({ existing: { metadata: { identifier: 'shows' }, files: [] } });
    const res = await POST(makeRequest({ title: 'Shows' }));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/already in use/);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it("reports an identifier taken by someone else's hidden item as in use", async () => {
    mockItems({ putStatus: 403 });
    const res = await POST(makeRequest({ title: 'Shows' }));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/already in use/);
  });

  it('says so when the collection exists but its picture could not be stored', async () => {
    mockItems({ filePutStatus: 500 });
    const image = new File([new Uint8Array([1])], 'c.jpg', { type: 'image/jpeg' });
    const res = await POST(makeRequest({ title: 'Shows' }, { image }));
    expect(res.status).toBe(502);
    const body = (await res.json()) as { ok: boolean; error: string; detailsUrl: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/was created, but its image/);
    expect(body.detailsUrl).toBe('/details/shows');
  });

  it('answers plainly when the items service is down', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('connect ECONNREFUSED');
      }),
    );
    const res = await POST(makeRequest({ title: 'Shows' }));
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).not.toMatch(/ECONNREFUSED/);
  });
});
