import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// The server-only seams are replaced so the route runs with no database, no auth stack and no
// engine. What is under test is the route's own decisions: who gets a playlist and what is in it.
vi.mock('../../lib/session', () => ({ getSession: vi.fn() }));
vi.mock('../../lib/owner-manage', () => ({ getOwnedItem: vi.fn() }));
vi.mock('../../lib/api', () => ({
  fetchItem: vi.fn(),
  fetchItemForViewer: vi.fn(),
  downloadUrl: (id: string, name: string, token?: string) =>
    `https://dl.example/download/${id}/${name.split('/').map(encodeURIComponent).join('/')}${token ? `?token=${token}` : ''}`,
}));
vi.mock('../../lib/download-token', () => ({
  isItemRestricted: (md: Record<string, unknown> | undefined) => md?.['access-restricted-item'] === 'true',
  lockedFilesOf: (md: Record<string, unknown> | undefined) => new Set((md?.locked as string[] | undefined) ?? []),
  tokenForFile: vi.fn(),
}));

import { getSession } from '../../lib/session';
import { getOwnedItem } from '../../lib/owner-manage';
import { fetchItem, fetchItemForViewer } from '../../lib/api';
import { tokenForFile } from '../../lib/download-token';
import { GET } from './route';

const session = getSession as unknown as Mock;
const owned = getOwnedItem as unknown as Mock;
const anon = fetchItem as unknown as Mock;
const asViewer = fetchItemForViewer as unknown as Mock;
const token = tokenForFile as unknown as Mock;

const ALBUM = {
  identifier: 'album',
  found: true,
  mediatype: 'audio',
  metadata: {},
  files: [
    { name: 'A02 Two.flac', source: 'original', title: 'Two', track: '2' },
    { name: 'A02 Two.mp3', source: 'derivative', original: 'A02 Two.flac', length: '03:10' },
    { name: 'A01 One.flac', source: 'original', title: 'One', track: '1', length: '246.86' },
    { name: 'A01 One.mp3', source: 'derivative', original: 'A01 One.flac', length: '04:07' },
    { name: 'cover.jpg', source: 'original' },
  ],
};

const get = (id = 'album') =>
  GET(new Request(`https://app.example/playlist/${id}`), { params: Promise.resolve({ identifier: id }) });

beforeEach(() => {
  for (const m of [session, owned, anon, asViewer, token]) m.mockReset();
  session.mockResolvedValue(null);
  owned.mockResolvedValue(null);
  anon.mockResolvedValue(ALBUM);
  token.mockReturnValue(undefined);
});

describe('GET /playlist/{identifier}', () => {
  it('answers an M3U of the MP3 tracks in track order, with absolute addresses', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('audio/x-mpegurl; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="album_vbr.m3u"');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.text()).toBe(
      '#EXTM3U\n' +
        '#EXTINF:247,One\nhttps://dl.example/download/album/A01%20One.mp3\n' +
        '#EXTINF:190,Two\nhttps://dl.example/download/album/A02%20Two.mp3\n',
    );
  });

  it('answers 404 for a missing item, a darkened one, one that is not audio, or one without tracks', async () => {
    for (const item of [
      { identifier: 'album', found: false },
      { identifier: 'album', found: false, darkened: true },
      { identifier: 'album', found: false, error: 'ITEMS engine returned 500' },
      { ...ALBUM, mediatype: 'texts' },
      { ...ALBUM, files: [{ name: 'cover.jpg', source: 'original' }] },
    ]) {
      anon.mockResolvedValue(item);
      expect((await get()).status).toBe(404);
    }
    expect(asViewer).not.toHaveBeenCalled();
  });

  it("does not read a private item for a signed-in visitor who did not create it", async () => {
    anon.mockResolvedValue({ identifier: 'album', found: false });
    session.mockResolvedValue({ user: { id: 'someone-else' } });
    owned.mockResolvedValue(null);
    const res = await get();
    expect(res.status).toBe(404);
    expect(asViewer).not.toHaveBeenCalled();
  });

  it('gives the owner of a private item their playlist, each address with their token', async () => {
    anon.mockResolvedValue({ identifier: 'album', found: false });
    session.mockResolvedValue({ user: { id: 'owner' } });
    owned.mockResolvedValue({ visibility: 'private' });
    asViewer.mockResolvedValue(ALBUM);
    token.mockImplementation((_id: string, name: string, ctx: { ownerOfPrivate?: boolean; isOwner: boolean }) =>
      ctx.ownerOfPrivate && ctx.isOwner ? `t-${name.length}` : undefined,
    );
    const res = await get();
    expect(res.status).toBe(200);
    expect(asViewer).toHaveBeenCalledWith('album', 'owner');
    expect(await res.text()).toContain('https://dl.example/download/album/A01%20One.mp3?token=t-11\n');
  });

  it('refuses a login-gated item to a visitor who is not signed in', async () => {
    anon.mockResolvedValue({ ...ALBUM, metadata: { 'access-restricted-item': 'true' } });
    expect((await get()).status).toBe(403);
  });

  it('leaves locked files out for everyone but the owner', async () => {
    anon.mockResolvedValue({ ...ALBUM, metadata: { locked: ['A01 One.flac', 'A01 One.mp3'] } });
    const visitor = await (await get()).text();
    expect(visitor).not.toContain('One');
    expect(visitor).toContain('A02%20Two.mp3');

    session.mockResolvedValue({ user: { id: 'owner' } });
    owned.mockResolvedValue({ visibility: 'public' });
    expect(await (await get()).text()).toContain('A01%20One.mp3');
  });
});
