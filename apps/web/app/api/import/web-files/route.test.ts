import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../lib/session', () => ({ getSession: vi.fn() }));
vi.mock('../../../lib/keypair', () => ({ recoverActiveSecret: vi.fn() }));
vi.mock('../../../lib/owner-manage', () => ({ getEditableItem: vi.fn() }));
vi.mock('../../../lib/roles', () => ({ requireImporter: vi.fn() }));
vi.mock('../../../lib/items-fetch', () => ({ itemsFetch: vi.fn() }));
const db = { itemFile: { findFirst: vi.fn() }, webSource: { findUnique: vi.fn() } };
vi.mock('@ia-foss/db', () => ({ getPrisma: () => db }));

import { getSession } from '../../../lib/session';
import { recoverActiveSecret } from '../../../lib/keypair';
import { getEditableItem } from '../../../lib/owner-manage';
import { requireImporter } from '../../../lib/roles';
import { itemsFetch } from '../../../lib/items-fetch';
import { GET, POST } from './route';

const importer = requireImporter as unknown as Mock;
const editable = getEditableItem as unknown as Mock;
const fetchItems = itemsFetch as unknown as Mock;

function post(body: unknown, origin = 'https://app.example'): Request {
  return new Request('https://app.example/api/import/web-files', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  process.env.IA_WEB_FILE_IMPORT = 'item';
  importer.mockReset().mockResolvedValue({ userId: 'u1', role: 'owner', mayImport: false });
  (getSession as unknown as Mock).mockReset().mockResolvedValue({ user: { id: 'u1', name: 'Dee' } });
  (recoverActiveSecret as unknown as Mock).mockReset().mockResolvedValue({ accessKey: 'AK', secret: 'SK' });
  editable.mockReset();
  fetchItems.mockReset();
  db.itemFile.findFirst.mockReset();
  db.webSource.findUnique.mockReset();
});

describe('POST /api/import/web-files', () => {
  it('is only for archives that keep these files in items', async () => {
    delete process.env.IA_WEB_FILE_IMPORT;
    expect((await POST(post({ filenames: ['a.wacz'] }))).status).toBe(409);
    expect(fetchItems).not.toHaveBeenCalled();
  });
  it('is for importers on this site only', async () => {
    expect((await POST(post({ filenames: ['a.wacz'] }, 'https://evil.example'))).status).toBe(403);
    importer.mockResolvedValueOnce(null);
    expect((await POST(post({ filenames: ['a.wacz'] }))).status).toBe(403);
    expect(fetchItems).not.toHaveBeenCalled();
  });
  it('takes web capture files only', async () => {
    expect((await POST(post({ filenames: ['a.wacz', 'notes.txt'] }))).status).toBe(400);
    expect((await POST(post({ filenames: [] }))).status).toBe(400);
  });
  it('makes a new web item named after the file, never writing over one in use', async () => {
    fetchItems.mockResolvedValueOnce(new Response('', { status: 409 })).mockResolvedValueOnce(new Response('', { status: 200 }));
    const res = await POST(post({ filenames: ['swarmtraces-2026-11-28.wacz'], visibility: 'private' }));
    expect(await res.json()).toEqual({ ok: true, identifier: 'swarmtraces-2026-11-28-2', created: true });
    const [url, init] = fetchItems.mock.calls[0] as [string, { method: string; headers: Record<string, string> }];
    expect(url).toMatch(/\/swarmtraces-2026-11-28$/);
    expect(init.method).toBe('PUT');
    expect(init.headers['x-ia-create-only']).toBe('1');
    expect(init.headers['x-archive-visibility']).toBe('private');
    expect(Object.values(init.headers)).toContain('web');
    expect(fetchItems.mock.calls[1]![0]).toMatch(/\/swarmtraces-2026-11-28-2$/);
  });
  it('uses an item of yours when named, and refuses one you cannot change', async () => {
    editable.mockResolvedValueOnce({ id: 'row', identifier: 'mine', darkened: false });
    expect(await (await POST(post({ filenames: ['a.warc'], item: 'https://x/details/mine' }))).json()).toEqual({
      ok: true,
      identifier: 'mine',
      created: false,
    });
    editable.mockResolvedValueOnce(null);
    expect((await POST(post({ filenames: ['a.warc'], item: 'theirs' }))).status).toBe(404);
    expect(fetchItems).not.toHaveBeenCalled();
  });
});

describe('GET /api/import/web-files', () => {
  const get = () => GET(new Request('https://app.example/api/import/web-files?identifier=mine&name=a.wacz'));
  it('says how the file is getting on', async () => {
    editable.mockResolvedValue({ id: 'row', identifier: 'mine' });
    db.itemFile.findFirst.mockResolvedValue({ currentRevisionId: 'rev' });
    db.webSource.findUnique.mockResolvedValueOnce(null);
    expect(await (await get()).json()).toMatchObject({ ok: true, state: null });
    db.webSource.findUnique.mockResolvedValueOnce({ id: 's1', webState: 'indexing', pages: null, note: null, desired: 'publish' });
    expect(await (await get()).json()).toMatchObject({ state: 'indexing', sites: [] });
    db.webSource.findUnique.mockResolvedValueOnce({ id: 's1', webState: 'published', pages: 3, note: null, desired: 'withdraw' });
    expect(await (await get()).json()).toMatchObject({ state: 'withdrawn' });
  });
  it('only for items you may change', async () => {
    editable.mockResolvedValueOnce(null);
    expect((await get()).status).toBe(404);
  });
});
