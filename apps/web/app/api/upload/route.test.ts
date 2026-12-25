import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createHash } from 'node:crypto';

// Mock the server-only seams the proxy depends on so the route runs with NO database, NO argon2,
// and NO IA_AUTH_SECRET. Replacing the whole modules means their heavy top-level imports
// (@node-rs/argon2, Prisma, better-auth, next/headers) never load.
vi.mock('../../lib/session', () => ({ getSession: vi.fn() }));
vi.mock('../../lib/keypair', () => ({ recoverActiveSecret: vi.fn() }));
vi.mock('../../lib/owner-manage', () => ({ getEditableItem: vi.fn() }));

import { getSession } from '../../lib/session';
import { recoverActiveSecret } from '../../lib/keypair';
import { getEditableItem } from '../../lib/owner-manage';
import { POST } from './route';

const getSessionMock = getSession as unknown as Mock;
const recoverMock = recoverActiveSecret as unknown as Mock;

const APP_URL = 'https://app.example/api/upload';
const FILE_BYTES = new Uint8Array([104, 101, 108, 108, 111]); // "hello"
const EXPECTED_MD5 = createHash('md5').update(FILE_BYTES).digest('hex');

interface Opts {
  origin?: string | null;
  fields?: Record<string, string | string[]>;
  withFile?: boolean;
}

function makeRequest(opts: Opts = {}): Request {
  const fd = new FormData();
  const fields = opts.fields ?? { title: 'My Item' };
  for (const [k, v] of Object.entries(fields)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  if (opts.withFile !== false) {
    fd.append('file', new File([FILE_BYTES], 'hello.txt', { type: 'text/plain' }));
  }
  const headers: Record<string, string> = {};
  const origin = opts.origin === undefined ? 'https://app.example' : opts.origin;
  if (origin) headers.origin = origin;
  return new Request(APP_URL, { method: 'POST', body: fd, headers });
}

/** A mock upstream fetch returning a given status; records calls for assertion. */
function mockUpstream(status = 200, body = ''): Mock {
  const fn = vi.fn(async () => new Response(body, { status }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

/** The headers object passed to a recorded fetch call (the route sends a plain Record). */
function headersOf(fetchMock: Mock, call: number): Record<string, string> {
  return fetchMock.mock.calls[call]![1]!.headers as Record<string, string>;
}

beforeEach(() => {
  getSessionMock.mockReset();
  recoverMock.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('POST /api/upload — auth + CSRF gates', () => {
  it('rejects an anonymous request with 401', async () => {
    getSessionMock.mockResolvedValue(null);
    const fetchMock = mockUpstream();
    const res = await POST(makeRequest());
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects an authed-but-unverified user up front (emailVerified false) with 403, no form parse', async () => {
    getSessionMock.mockResolvedValue({ user: { id: 'u1', emailVerified: false } });
    const fetchMock = mockUpstream();
    const res = await POST(makeRequest());
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/verify your email/i);
    // The gate fires BEFORE credential recovery and any upstream work.
    expect(recoverMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a verified user whose keypair is not provisioned yet with 403', async () => {
    getSessionMock.mockResolvedValue({ user: { id: 'u1', emailVerified: true } });
    recoverMock.mockResolvedValue(null); // verified, but no active key recovered
    const fetchMock = mockUpstream();
    const res = await POST(makeRequest());
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/cannot upload yet/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a cross-origin request with 403 before any auth/upstream work', async () => {
    getSessionMock.mockResolvedValue({ user: { id: 'u1', emailVerified: true } });
    recoverMock.mockResolvedValue({ accessKey: 'AK', secret: 'sek' });
    const fetchMock = mockUpstream();
    const res = await POST(makeRequest({ origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expect(getSessionMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/upload — ias3 bridge', () => {
  const SECRET = 'sEcReT_test-xyz789'; // base64url-shaped, distinctive for the leak assertion
  const ACCESS = 'AKtest_123';

  beforeEach(() => {
    getSessionMock.mockResolvedValue({ user: { id: 'u1', emailVerified: true } });
    recoverMock.mockResolvedValue({ accessKey: ACCESS, secret: SECRET });
  });

  it('performs make-bucket + per-file PUT with LOW auth from the recovered keypair', async () => {
    const fetchMock = mockUpstream(200);
    const res = await POST(
      makeRequest({
        fields: {
          title: 'My Item',
          visibility: 'unlisted',
          mediatype: 'texts',
          creator: 'José Martí',
          subject: ['history', 'maps'],
        },
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; identifier: string; detailsUrl: string };
    expect(body).toEqual({ ok: true, identifier: 'my-item', detailsUrl: '/details/my-item' });

    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 1) make-bucket
    expect(fetchMock.mock.calls[0]![0]).toBe('http://127.0.0.1:8080/my-item');
    const mk = headersOf(fetchMock, 0);
    // Uses the RECOVERED secret, not a hardcoded value.
    expect(mk.authorization).toBe(`LOW ${ACCESS}:${SECRET}`);
    expect(mk['x-archive-auto-make-bucket']).toBe('1');
    // A new item or nothing: never merged into an item that already has this address.
    expect(mk['x-ia-create-only']).toBe('1');
    expect(mk['x-archive-visibility']).toBe('unlisted');
    expect(mk['x-archive-meta00-title']).toBe('uri(My%20Item)');
    expect(mk['x-archive-meta00-mediatype']).toBe('texts');
    expect(mk['x-archive-meta00-creator']).toBe('uri(Jos%C3%A9%20Mart%C3%AD)');
    expect(mk['x-archive-meta00-subject']).toBe('history');
    expect(mk['x-archive-meta01-subject']).toBe('maps');

    // 2) file PUT
    expect(fetchMock.mock.calls[1]![0]).toBe('http://127.0.0.1:8080/my-item/hello.txt');
    const fileHeaders = headersOf(fetchMock, 1);
    expect(fileHeaders.authorization).toBe(`LOW ${ACCESS}:${SECRET}`);
    expect(fileHeaders['content-md5']).toBe(EXPECTED_MD5);
    // The File/Blob is passed as the body; undici derives Content-Length from it at the transport.
    expect(fetchMock.mock.calls[1]![1]!.body).toBeInstanceOf(Blob);
  });

  it('stamps the uploader from the session user display name (never the email)', async () => {
    getSessionMock.mockResolvedValue({
      user: { id: 'u1', emailVerified: true, name: 'Ada Lovelace', email: 'ada@example.com' },
    });
    const fetchMock = mockUpstream(200);
    await POST(makeRequest({ fields: { title: 'My Item' } }));
    const mk = headersOf(fetchMock, 0);
    expect(mk['x-archive-meta00-uploader']).toBe('uri(Ada%20Lovelace)');
    // The email must never leak into public item metadata.
    const headerValues = Object.values(mk).join(' ');
    expect(headerValues).not.toContain('ada@example.com');
    expect(headerValues).not.toContain('ada%40example.com');
  });

  it('omits the uploader field when the session has no display name', async () => {
    getSessionMock.mockResolvedValue({ user: { id: 'u1', emailVerified: true } });
    const fetchMock = mockUpstream(200);
    await POST(makeRequest({ fields: { title: 'My Item' } }));
    expect(headersOf(fetchMock, 0)['x-archive-meta00-uploader']).toBeUndefined();
  });

  it('never echoes the secret in the success response', async () => {
    mockUpstream(200);
    const res = await POST(makeRequest());
    const text = await res.text();
    expect(text).not.toContain(SECRET);
  });

  it('derives the identifier from an explicit field when given', async () => {
    const fetchMock = mockUpstream(200);
    await POST(makeRequest({ fields: { title: 'Ignored', identifier: 'explicit_id-1' } }));
    expect(fetchMock.mock.calls[0]![0]).toBe('http://127.0.0.1:8080/explicit_id-1');
  });

  it('rejects a reserved identifier with 400 and no upstream call', async () => {
    const fetchMock = mockUpstream(200);
    const res = await POST(makeRequest({ fields: { title: 'x', identifier: 'search' } }));
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requires at least one file', async () => {
    const fetchMock = mockUpstream(200);
    const res = await POST(makeRequest({ withFile: false, fields: { title: 'No files' } }));
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('surfaces an ias3 S3-XML error as a readable message + upstream status, no secret leak', async () => {
    const xml =
      '<?xml version="1.0"?><Error><Code>AccessDenied</Code>' +
      '<Message>Access denied</Message><Resource>/my-item</Resource></Error>';
    const fetchMock = vi.fn(async () => new Response(xml, { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await POST(makeRequest({ fields: { title: 'My Item' } }));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/failed: Access denied/);
    expect(JSON.stringify(body)).not.toContain(SECRET);
  });

  it('an address already in use is refused, with the way to add files to it for those who may', async () => {
    const xml = '<Error><Code>BucketAlreadyExists</Code><Message>There is already an item with this identifier.</Message></Error>';
    const fetchMock = vi.fn(async () => new Response(xml, { status: 409 }));
    vi.stubGlobal('fetch', fetchMock);
    const editable = getEditableItem as unknown as Mock;
    editable.mockResolvedValueOnce({ id: 'row', own: true, darkened: false });
    let res = await POST(makeRequest({ fields: { title: 'My Item' } }));
    expect(res.status).toBe(409);
    let body = (await res.json()) as { ok: boolean; error: string; editUrl?: string };
    expect(body.error).toMatch(/already an item at this address/);
    expect(body.editUrl).toBe('/edit/my-item/files');
    expect(editable).toHaveBeenCalledWith('u1', 'my-item');
    // Nothing more was sent: no description, no files.
    expect(fetchMock).toHaveBeenCalledTimes(1);

    editable.mockResolvedValueOnce(null);
    res = await POST(makeRequest({ fields: { title: 'My Item' } }));
    body = (await res.json()) as { ok: boolean; error: string; editUrl?: string };
    expect(body.error).toMatch(/Choose another Page URL/);
    expect(body.editUrl).toBeUndefined();
  });

  it('hides the detail of a failure on our side and answers plainly when storage is down', async () => {
    const xml = '<Error><Code>InternalError</Code><Message>ECONNREFUSED 10.0.0.5:3900</Message></Error>';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(xml, { status: 500 })));
    let res = await POST(makeRequest({ fields: { title: 'My Item' } }));
    expect(res.status).toBe(502);
    let body = (await res.json()) as { ok: boolean; error: string };
    expect(body.error).toMatch(/could not store your upload right now/);
    expect(body.error).not.toMatch(/ECONNREFUSED|InternalError|10\.0\.0\.5/);

    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed');
    }));
    res = await POST(makeRequest({ fields: { title: 'My Item' } }));
    expect(res.status).toBe(502);
    body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/could not store your upload right now/);
    expect(JSON.stringify(body)).not.toContain(SECRET);
  });

  it('sends a long description as a follow-up edit instead of a header', async () => {
    const fetchMock = mockUpstream();
    const long = 'A long description. '.repeat(400); // 8,000 characters
    const res = await POST(makeRequest({ fields: { title: 'My Item', description: long } }));
    expect(res.status).toBe(200);
    // create the item, save the description, upload the file
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(Object.keys(headersOf(fetchMock, 0)).join(' ')).not.toMatch(/description/i);
    const [url, init] = fetchMock.mock.calls[1]! as [string, { method: string; body: string }];
    expect(url).toMatch(/\/metadata\/my-item$/);
    expect(init.method).toBe('POST');
    const patch = JSON.parse(new URLSearchParams(init.body).get('-patch')!) as unknown[];
    expect(patch).toEqual([{ op: 'add', path: '/description', value: long }]);
  });

  it('stores a formatted description as the few tags the item page shows', async () => {
    const fetchMock = mockUpstream();
    const filler = '<div>line</div>'.repeat(200); // long enough to travel as an edit
    const sent =
      '<p onclick="x()">Hi <span style="font-weight:bold">there</span></p><script>alert(1)</script>' +
      '<img src=x onerror=alert(2)><a href="javascript:alert(3)">bad</a>' + filler;
    const res = await POST(makeRequest({ fields: { title: 'My Item', description: sent } }));
    expect(res.status).toBe(200);
    const [, init] = fetchMock.mock.calls[1]! as [string, { body: string }];
    const patch = JSON.parse(new URLSearchParams(init.body).get('-patch')!) as unknown[];
    expect(patch).toEqual([{ op: 'add', path: '/description', value: `<p>Hi <b>there</b></p>bad${filler}` }]);
  });

  it('keeps a short description in the headers (one request fewer)', async () => {
    const fetchMock = mockUpstream();
    await POST(makeRequest({ fields: { title: 'My Item', description: 'Short.' } }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('refuses an enormous description plainly, before anything is created', async () => {
    const fetchMock = mockUpstream();
    const res = await POST(makeRequest({ fields: { title: 'My Item', description: 'x'.repeat(20_001) } }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/description is too long/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
