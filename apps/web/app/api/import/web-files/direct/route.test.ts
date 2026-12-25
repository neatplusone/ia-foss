import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../../lib/roles', () => ({ requireImporter: vi.fn() }));
vi.mock('../../../../lib/items-stream', () => ({ itemsPutStream: vi.fn() }));

import { requireImporter } from '../../../../lib/roles';
import { itemsPutStream } from '../../../../lib/items-stream';
import { DELETE, GET, PUT } from './route';

const importer = requireImporter as unknown as Mock;
const stream = itemsPutStream as unknown as Mock;
const BYTES = new TextEncoder().encode('WARC/1.0');

function put(name = 'swarm.wacz', opts: { origin?: string; visibility?: string } = {}): Request {
  const q = new URLSearchParams({ name, ...(opts.visibility ? { visibility: opts.visibility } : {}) });
  return new Request(`https://app.example/api/import/web-files/direct?${q.toString()}`, {
    method: 'PUT',
    headers: { origin: opts.origin ?? 'https://app.example', 'content-length': String(BYTES.length) },
    body: BYTES,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
}

beforeEach(() => {
  delete process.env.IA_WEB_FILE_IMPORT;
  importer.mockReset().mockResolvedValue({ userId: 'u1', role: 'owner', mayImport: false });
  stream.mockReset().mockResolvedValue(new Response(JSON.stringify({ id: 'file-01abc0000000' }), { status: 200 }));
});
afterEach(() => vi.unstubAllGlobals());

describe('PUT /api/import/web-files/direct', () => {
  it('streams the file to the web archive, with no item', async () => {
    const res = await PUT(put('swarm.wacz', { visibility: 'private' }));
    expect(await res.json()).toEqual({ ok: true, id: 'file-01abc0000000' });
    const [url, headers, body] = stream.mock.calls[0] as [string, Record<string, string>, unknown];
    expect(url).toMatch(/\/internal\/web-files\?filename=swarm.wacz&visibility=private$/);
    expect(headers['content-length']).toBe(String(BYTES.length));
    expect(body).toBeInstanceOf(ReadableStream);
  });
  it('is for importers on this site, and only for web capture files', async () => {
    expect((await PUT(put('a.wacz', { origin: 'https://evil.example' }))).status).toBe(403);
    importer.mockResolvedValueOnce(null);
    expect((await PUT(put())).status).toBe(403);
    expect((await PUT(put('notes.txt'))).status).toBe(400);
    expect(stream).not.toHaveBeenCalled();
  });
  it('is off when the archive keeps these files in items', async () => {
    process.env.IA_WEB_FILE_IMPORT = 'item';
    expect((await PUT(put())).status).toBe(409);
    expect(stream).not.toHaveBeenCalled();
  });
  it('passes on why a file was refused', async () => {
    stream.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'this WACZ file has no WARC files in it' }), { status: 400 }));
    expect(await (await PUT(put())).json()).toMatchObject({ ok: false, error: '“swarm.wacz” was not added: this WACZ file has no WARC files in it' });
    stream.mockResolvedValueOnce(new Response('{}', { status: 413 }));
    expect((await PUT(put())).status).toBe(413);
  });
});

describe('GET and DELETE /api/import/web-files/direct', () => {
  it('lists the files added, for importers only', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ files: [{ id: 'file-1' }] }), { status: 200 }));
    vi.stubGlobal('fetch', f);
    expect(await (await GET(new Request('https://app.example/x'))).json()).toEqual({ ok: true, files: [{ id: 'file-1' }] });
    importer.mockResolvedValueOnce(null);
    expect((await GET(new Request('https://app.example/x'))).status).toBe(403);
  });
  it('says when the web archive refuses this website, instead of "not answering"', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"not allowed"}', { status: 401 })));
    const res = await GET(new Request('https://app.example/x'));
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/same shared secret \(IA_FOSS_INTERNAL_TOKEN\)/);
    stream.mockResolvedValueOnce(new Response('{"error":"not allowed"}', { status: 401 }));
    expect((await (await PUT(put())).json()).error).toMatch(/^“swarm.wacz” was not added\. .*shared secret/);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    expect((await (await GET(new Request('https://app.example/x'))).json()).error).toMatch(/answered 500/);
  });
  it('removes only a file added this way', async () => {
    const f = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', f);
    const del = (id: string) => DELETE(new Request(`https://app.example/x?id=${id}`, { method: 'DELETE', headers: { origin: 'https://app.example' } }));
    expect((await del('file-01abc0000000')).status).toBe(200);
    expect(String((f.mock.calls[0] as unknown as [string])[0])).toMatch(/\/internal\/web-files\/file-01abc0000000$/);
    expect((await del('cmwdtfg5o0000rzqa54qi2v8o')).status).toBe(404);
    expect(f).toHaveBeenCalledTimes(1);
  });
});
