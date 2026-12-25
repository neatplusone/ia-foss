import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// Replace the server-only seams so the route runs with NO database, NO auth stack, and NO env.
vi.mock('../../lib/session', () => ({ getSession: vi.fn() }));
vi.mock('../../lib/stats', () => ({ reviewsEnabled: vi.fn() }));
vi.mock('../../lib/reviews', () => ({
  upsertReview: vi.fn(),
  deleteReview: vi.fn(),
  RATING_MIN: 1,
  RATING_MAX: 5,
  TITLE_MAX: 200,
  BODY_MAX: 5000,
}));

import { getSession } from '../../lib/session';
import { reviewsEnabled } from '../../lib/stats';
import { upsertReview, deleteReview } from '../../lib/reviews';
import { POST, DELETE } from './route';

const getSessionMock = getSession as unknown as Mock;
const reviewsEnabledMock = reviewsEnabled as unknown as Mock;
const upsertMock = upsertReview as unknown as Mock;
const deleteMock = deleteReview as unknown as Mock;

const APP_URL = 'https://app.example/api/review';

interface Opts {
  origin?: string | null;
  body?: unknown;
  raw?: string;
}

function makeRequest(method: 'POST' | 'DELETE', opts: Opts = {}): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const origin = opts.origin === undefined ? 'https://app.example' : opts.origin;
  if (origin) headers.origin = origin;
  const fallback =
    method === 'POST'
      ? { identifier: 'demo', rating: 5, title: 'Great', body: 'Loved it' }
      : { identifier: 'demo' };
  const body = opts.raw !== undefined ? opts.raw : JSON.stringify(opts.body ?? fallback);
  return new Request(APP_URL, { method, headers, body });
}

beforeEach(() => {
  getSessionMock.mockReset();
  reviewsEnabledMock.mockReset();
  upsertMock.mockReset();
  deleteMock.mockReset();
  reviewsEnabledMock.mockReturnValue(true);
  getSessionMock.mockResolvedValue({ user: { id: 'user1', email: 'u@demo.test' } });
  upsertMock.mockResolvedValue('created');
  deleteMock.mockResolvedValue('deleted');
});
afterEach(() => vi.restoreAllMocks());

describe('POST /api/review — gates', () => {
  it('403 cross-origin, before toggle/auth/DB', async () => {
    const res = await POST(makeRequest('POST', { origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expect(reviewsEnabledMock).not.toHaveBeenCalled();
    expect(getSessionMock).not.toHaveBeenCalled();
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it('404 when reviews are disabled, before auth', async () => {
    reviewsEnabledMock.mockReturnValue(false);
    const res = await POST(makeRequest('POST'));
    expect(res.status).toBe(404);
    expect(getSessionMock).not.toHaveBeenCalled();
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it('401 for an anonymous request', async () => {
    getSessionMock.mockResolvedValue(null);
    const res = await POST(makeRequest('POST'));
    expect(res.status).toBe(401);
    expect(upsertMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/review — body validation', () => {
  it('400 on a non-JSON body', async () => {
    const res = await POST(makeRequest('POST', { raw: 'not json' }));
    expect(res.status).toBe(400);
  });
  it('400 when identifier is missing', async () => {
    const res = await POST(makeRequest('POST', { body: { rating: 5, title: 't', body: 'b' } }));
    expect(res.status).toBe(400);
  });
  it('400 when rating is out of range', async () => {
    const res = await POST(
      makeRequest('POST', { body: { identifier: 'demo', rating: 6, title: 't', body: 'b' } }),
    );
    expect(res.status).toBe(400);
    expect(upsertMock).not.toHaveBeenCalled();
  });
  it('400 when rating is not an integer', async () => {
    const res = await POST(
      makeRequest('POST', { body: { identifier: 'demo', rating: 4.5, title: 't', body: 'b' } }),
    );
    expect(res.status).toBe(400);
  });
  it('400 when title is empty', async () => {
    const res = await POST(
      makeRequest('POST', { body: { identifier: 'demo', rating: 5, title: '  ', body: 'b' } }),
    );
    expect(res.status).toBe(400);
  });
  it('400 when body is empty', async () => {
    const res = await POST(
      makeRequest('POST', { body: { identifier: 'demo', rating: 5, title: 't', body: '' } }),
    );
    expect(res.status).toBe(400);
  });
});

describe('POST /api/review — happy path', () => {
  it('upserts (trimmed) and returns the outcome', async () => {
    upsertMock.mockResolvedValue('updated');
    const res = await POST(
      makeRequest('POST', {
        body: { identifier: ' demo ', rating: 4, title: ' Nice ', body: ' Good read ' },
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: 'updated' });
    expect(upsertMock).toHaveBeenCalledWith({
      userId: 'user1',
      identifier: 'demo',
      rating: 4,
      title: 'Nice',
      body: 'Good read',
    });
  });

  it('treats a missing rating as unrated (0) — rating is optional', async () => {
    const res = await POST(
      makeRequest('POST', { body: { identifier: 'demo', title: 't', body: 'b' } }),
    );
    expect(res.status).toBe(200);
    expect(upsertMock).toHaveBeenCalledWith(expect.objectContaining({ rating: 0 }));
  });

  it('accepts an explicit rating of 0 (no star rating)', async () => {
    const res = await POST(
      makeRequest('POST', { body: { identifier: 'demo', rating: 0, title: 't', body: 'b' } }),
    );
    expect(res.status).toBe(200);
    expect(upsertMock).toHaveBeenCalledWith(expect.objectContaining({ rating: 0 }));
  });

  it('404 when the item does not exist', async () => {
    upsertMock.mockResolvedValue('no-item');
    const res = await POST(makeRequest('POST', { body: { identifier: 'ghost', rating: 5, title: 't', body: 'b' } }));
    expect(res.status).toBe(404);
  });
});

describe('DELETE /api/review', () => {
  it('403 cross-origin', async () => {
    const res = await DELETE(makeRequest('DELETE', { origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expect(deleteMock).not.toHaveBeenCalled();
  });
  it('401 anonymous', async () => {
    getSessionMock.mockResolvedValue(null);
    const res = await DELETE(makeRequest('DELETE'));
    expect(res.status).toBe(401);
  });
  it('removes the caller’s own review', async () => {
    deleteMock.mockResolvedValue('deleted');
    const res = await DELETE(makeRequest('DELETE', { body: { identifier: 'demo' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: 'deleted' });
    expect(deleteMock).toHaveBeenCalledWith('user1', 'demo');
  });
  it('404 when the item does not exist', async () => {
    deleteMock.mockResolvedValue('no-item');
    const res = await DELETE(makeRequest('DELETE', { body: { identifier: 'ghost' } }));
    expect(res.status).toBe(404);
  });
});
