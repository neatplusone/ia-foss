import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// Replace the server-only seams so the route runs with NO database, NO auth stack, and NO env.
vi.mock('../../lib/session', () => ({ getSession: vi.fn() }));
vi.mock('../../lib/stats', () => ({ getStatsToggles: vi.fn() }));
vi.mock('../../lib/favorites', () => ({ setFavorite: vi.fn() }));

import { getSession } from '../../lib/session';
import { getStatsToggles } from '../../lib/stats';
import { setFavorite } from '../../lib/favorites';
import { POST } from './route';

const getSessionMock = getSession as unknown as Mock;
const togglesMock = getStatsToggles as unknown as Mock;
const setFavoriteMock = setFavorite as unknown as Mock;

const APP_URL = 'https://app.example/api/favorite';

interface Opts {
  origin?: string | null;
  body?: unknown;
  raw?: string; // a non-JSON raw body (overrides body)
}

function makeRequest(opts: Opts = {}): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const origin = opts.origin === undefined ? 'https://app.example' : opts.origin;
  if (origin) headers.origin = origin;
  const body =
    opts.raw !== undefined
      ? opts.raw
      : JSON.stringify(opts.body ?? { identifier: 'demo', favorite: true });
  return new Request(APP_URL, { method: 'POST', headers, body });
}

beforeEach(() => {
  getSessionMock.mockReset();
  togglesMock.mockReset();
  setFavoriteMock.mockReset();
  // Default: favorites ON + a signed-in user (individual tests override as needed).
  togglesMock.mockReturnValue({ views: false, favorites: true, downloads: false });
  getSessionMock.mockResolvedValue({ user: { id: 'user1' } });
});
afterEach(() => vi.restoreAllMocks());

describe('POST /api/favorite — gates', () => {
  it('rejects a cross-origin request with 403 before any toggle/auth/DB work', async () => {
    const res = await POST(makeRequest({ origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expect(togglesMock).not.toHaveBeenCalled();
    expect(getSessionMock).not.toHaveBeenCalled();
    expect(setFavoriteMock).not.toHaveBeenCalled();
  });

  it('returns 404 (feature disabled) when IA_STATS_FAVORITES is off, before auth', async () => {
    togglesMock.mockReturnValue({ views: false, favorites: false, downloads: false });
    const res = await POST(makeRequest());
    expect(res.status).toBe(404);
    expect(getSessionMock).not.toHaveBeenCalled();
    expect(setFavoriteMock).not.toHaveBeenCalled();
  });

  it('rejects an anonymous request with 401', async () => {
    getSessionMock.mockResolvedValue(null);
    const res = await POST(makeRequest());
    expect(res.status).toBe(401);
    expect(setFavoriteMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/favorite — body validation', () => {
  it('400 on a non-JSON body', async () => {
    const res = await POST(makeRequest({ raw: 'not json' }));
    expect(res.status).toBe(400);
    expect(setFavoriteMock).not.toHaveBeenCalled();
  });

  it('400 when identifier is missing', async () => {
    const res = await POST(makeRequest({ body: { favorite: true } }));
    expect(res.status).toBe(400);
  });

  it('400 when favorite is not a boolean', async () => {
    const res = await POST(makeRequest({ body: { identifier: 'demo', favorite: 'yes' } }));
    expect(res.status).toBe(400);
  });
});

describe('POST /api/favorite — happy path', () => {
  it('favorites an item and returns { favorited, favorites }', async () => {
    setFavoriteMock.mockResolvedValue({ favorited: true, favorites: 5 });
    const res = await POST(makeRequest({ body: { identifier: 'demo', favorite: true } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, favorited: true, favorites: 5 });
    expect(setFavoriteMock).toHaveBeenCalledWith('user1', 'demo', true);
  });

  it('unfavorites an item', async () => {
    setFavoriteMock.mockResolvedValue({ favorited: false, favorites: 4 });
    const res = await POST(makeRequest({ body: { identifier: 'demo', favorite: false } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, favorited: false, favorites: 4 });
    expect(setFavoriteMock).toHaveBeenCalledWith('user1', 'demo', false);
  });

  it('404 when the item does not exist (setFavorite → null)', async () => {
    setFavoriteMock.mockResolvedValue(null);
    const res = await POST(makeRequest({ body: { identifier: 'ghost', favorite: true } }));
    expect(res.status).toBe(404);
  });

  it('is idempotent at the route level: a repeated favorite still returns the same count', async () => {
    setFavoriteMock.mockResolvedValue({ favorited: true, favorites: 1 });
    const a = await POST(makeRequest({ body: { identifier: 'demo', favorite: true } }));
    const b = await POST(makeRequest({ body: { identifier: 'demo', favorite: true } }));
    expect(await a.json()).toEqual({ ok: true, favorited: true, favorites: 1 });
    expect(await b.json()).toEqual({ ok: true, favorited: true, favorites: 1 });
  });
});
