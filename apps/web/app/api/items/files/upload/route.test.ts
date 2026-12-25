import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// The server-only seams, replaced whole so no database, argon2 or auth library loads.
vi.mock('../../../../lib/session', () => ({ getSession: vi.fn() }));
vi.mock('../../../../lib/keypair', () => ({ recoverActiveSecret: vi.fn() }));
vi.mock('../../../../lib/owner-manage', () => ({ getEditableItem: vi.fn(), addFileProblem: vi.fn() }));
vi.mock('../../../../lib/items-stream', () => ({ itemsPutStream: vi.fn() }));

import { getSession } from '../../../../lib/session';
import { recoverActiveSecret } from '../../../../lib/keypair';
import { addFileProblem, getEditableItem } from '../../../../lib/owner-manage';
import { itemsPutStream } from '../../../../lib/items-stream';
import { PUT } from './route';

const session = getSession as unknown as Mock;
const recover = recoverActiveSecret as unknown as Mock;
const editable = getEditableItem as unknown as Mock;
const problem = addFileProblem as unknown as Mock;

const BYTES = new TextEncoder().encode('hello');

function put(opts: { identifier?: string; name?: string; origin?: string | null; length?: string | null } = {}): Request {
  const q = new URLSearchParams({ identifier: opts.identifier ?? 'my-item', name: opts.name ?? 'disc 1/a b.txt' });
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const origin = opts.origin === undefined ? 'https://app.example' : opts.origin;
  if (origin) headers.origin = origin;
  const length = opts.length === undefined ? String(BYTES.length) : opts.length;
  if (length !== null) headers['content-length'] = length;
  return new Request(`https://app.example/api/items/files/upload?${q.toString()}`, {
    method: 'PUT',
    headers,
    body: BYTES,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
}

/** The items service's answer to the streamed PUT; records what was sent. */
function upstream(status = 200, body = '', headers: Record<string, string> = {}): Mock {
  const fn = itemsPutStream as unknown as Mock;
  fn.mockReset().mockImplementation(async () => new Response(body, { status, headers }));
  return fn;
}
const s3 = (code: string, message = 'x') => `<?xml version="1.0"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`;

beforeEach(() => {
  session.mockReset().mockResolvedValue({ user: { id: 'u1', emailVerified: true } });
  recover.mockReset().mockResolvedValue({ accessKey: 'AK', secret: 'SK' });
  editable.mockReset().mockResolvedValue({ id: 'item-row', own: true, darkened: false });
  problem.mockReset().mockResolvedValue(null);
});
afterEach(() => (itemsPutStream as unknown as Mock).mockReset());

describe('PUT /api/items/files/upload — who may', () => {
  it('refuses another site', async () => {
    const f = upstream();
    expect((await PUT(put({ origin: 'https://evil.example' }))).status).toBe(403);
    expect(f).not.toHaveBeenCalled();
  });
  it('refuses a visitor who is not signed in, and an unverified account', async () => {
    const f = upstream();
    session.mockResolvedValueOnce(null);
    expect((await PUT(put())).status).toBe(401);
    session.mockResolvedValueOnce({ user: { id: 'u1', emailVerified: false } });
    expect((await PUT(put())).status).toBe(403);
    expect(f).not.toHaveBeenCalled();
  });
  it('someone else’s item (or none) is 404; one made unavailable is 451', async () => {
    const f = upstream();
    editable.mockResolvedValueOnce(null);
    expect((await PUT(put())).status).toBe(404);
    editable.mockResolvedValueOnce({ id: 'item-row', own: true, darkened: true });
    expect((await PUT(put())).status).toBe(451);
    expect(f).not.toHaveBeenCalled();
  });
});

describe('PUT /api/items/files/upload — names', () => {
  it.each(['../x', 'a//b', 'x_meta.xml', '/a', 'a\\b', ''])('refuses %j before asking anything', async (name) => {
    const f = upstream();
    const res = await PUT(put({ name }));
    expect(res.status).toBe(400);
    expect(editable).not.toHaveBeenCalled();
    expect(f).not.toHaveBeenCalled();
  });
  it('refuses what the item as it is now does not allow (a copy the archive made, a folder’s name)', async () => {
    const f = upstream();
    problem.mockResolvedValueOnce('“talk.png” was made by the archive from another file and cannot be replaced.');
    const res = await PUT(put({ name: 'talk.png' }));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/made by the archive/);
    expect(problem).toHaveBeenCalledWith('item-row', 'talk.png');
    expect(f).not.toHaveBeenCalled();
  });
  it('refuses a size that is not a number', async () => {
    upstream();
    expect((await PUT(put({ length: '5x' }))).status).toBe(400);
  });
});

describe('PUT /api/items/files/upload — what is sent', () => {
  it('streams only the file into the existing item, under its own key', async () => {
    const f = upstream(200);
    const res = await PUT(put());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, name: 'disc 1/a b.txt' });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, h, body, signal] = f.mock.calls[0]! as unknown as [string, Record<string, string>, ReadableStream, AbortSignal];
    // Each part of the name encoded on its own: the folder stays a folder.
    expect(url).toBe('http://127.0.0.1:8080/my-item/disc%201/a%20b.txt');
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(h.authorization).toBe('LOW AK:SK');
    expect(h['content-type']).toBe('application/octet-stream');
    expect(h['content-length']).toBe('5');
    // The service checks the editor's name rules again when it keeps the file.
    expect(h['x-ia-file-editor']).toBe('1');
    // Nothing else about the item: no "make the item", no metadata, no visibility.
    expect(Object.keys(h).filter((k) => k.startsWith('x-archive'))).toEqual([]);
    // The body is passed on as a stream, not read first.
    expect(body).toBeInstanceOf(ReadableStream);
    expect(await new Response(body).text()).toBe('hello');
  });
  it('sends no length when the browser sent none', async () => {
    const f = upstream(200);
    await PUT(put({ length: null }));
    const h = (f.mock.calls[0]! as unknown as [string, Record<string, string>])[1];
    expect(h['content-length']).toBeUndefined();
  });
  it('an account with no key yet sends nothing', async () => {
    const f = upstream();
    recover.mockResolvedValueOnce(null);
    expect((await PUT(put())).status).toBe(403);
    expect(f).not.toHaveBeenCalled();
  });
});

describe('PUT /api/items/files/upload — answers in plain words', () => {
  const cases: Array<[number, string, number, RegExp]> = [
    [404, s3('NoSuchBucket'), 404, /no longer exists/],
    [400, s3('EntityTooLarge'), 413, /larger than this archive accepts/],
    [403, s3('QuotaExceeded'), 403, /storage space .* is full/],
    [400, s3('IncompleteBody'), 400, /did not arrive whole/],
    [409, s3('NameConflict', 'There is a folder called “a” in this item.'), 409, /folder called “a”/],
    [403, s3('AccessDenied'), 403, /cannot add files/],
    [451, s3('UnavailableForLegalReasons'), 451, /unavailable/],
    [500, s3('InternalError'), 502, /not answering/],
    [400, s3('InvalidArgument', 'That name is held.'), 400, /That name is held/],
  ];
  it.each(cases)('engine %i %s → %i', async (status, body, want, said) => {
    upstream(status, body);
    const res = await PUT(put());
    expect(res.status).toBe(want);
    const json = (await res.json()) as { ok: boolean; error: string };
    expect(json.ok).toBe(false);
    expect(json.error).toMatch(said);
    expect(json.error).not.toMatch(/<Code>|NoSuchBucket|AccessDenied/);
  });
  it('too many at once: says how long to wait, from the header or the sentence', async () => {
    upstream(429, '', { 'retry-after': '12' });
    let json = (await (await PUT(put())).json()) as { retryAfter: number };
    expect(json.retryAfter).toBe(12);
    upstream(429, JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'Rate limit exceeded: too many write requests. Retry in 7s.' } }));
    const res = await PUT(put());
    expect(res.status).toBe(429);
    json = (await res.json()) as { retryAfter: number };
    expect(json.retryAfter).toBe(7);
  });
  it('the archive not answering at all is a 502', async () => {
    (itemsPutStream as unknown as Mock).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    expect((await PUT(put())).status).toBe(502);
  });
});
