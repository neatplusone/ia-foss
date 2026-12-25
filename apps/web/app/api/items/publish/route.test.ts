import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// Replace the server-only seams so the route runs with NO database, NO auth stack, and NO env.
vi.mock('../../../lib/session', () => ({ getSession: vi.fn() }));
vi.mock('../../../lib/owner-items', () => ({ publishItems: vi.fn(), staffSetVisibility: vi.fn() }));

import { getSession } from '../../../lib/session';
import { publishItems, staffSetVisibility } from '../../../lib/owner-items';
import { POST } from './route';

const getSessionMock = getSession as unknown as Mock;
const publishMock = publishItems as unknown as Mock;

const APP_URL = 'https://app.example/api/items/publish';

interface Opts {
  origin?: string | null;
  body?: unknown;
  raw?: string;
}

function makeRequest(opts: Opts = {}): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const origin = opts.origin === undefined ? 'https://app.example' : opts.origin;
  if (origin) headers.origin = origin;
  const body =
    opts.raw !== undefined ? opts.raw : JSON.stringify(opts.body ?? { identifiers: ['demo'] });
  return new Request(APP_URL, { method: 'POST', headers, body });
}

beforeEach(() => {
  (staffSetVisibility as unknown as Mock).mockReset().mockResolvedValue(0);
  getSessionMock.mockReset();
  publishMock.mockReset();
  getSessionMock.mockResolvedValue({ user: { id: 'user1' } });
  publishMock.mockResolvedValue(1);
});
afterEach(() => vi.restoreAllMocks());

describe('POST /api/items/publish — gates', () => {
  it('rejects a cross-origin request with 403 before any auth/DB work', async () => {
    const res = await POST(makeRequest({ origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expect(getSessionMock).not.toHaveBeenCalled();
    expect(publishMock).not.toHaveBeenCalled();
  });

  it('rejects an anonymous request with 401', async () => {
    getSessionMock.mockResolvedValue(null);
    const res = await POST(makeRequest());
    expect(res.status).toBe(401);
    expect(publishMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/items/publish — body validation', () => {
  it('400 on a non-JSON body', async () => {
    const res = await POST(makeRequest({ raw: 'not json' }));
    expect(res.status).toBe(400);
    expect(publishMock).not.toHaveBeenCalled();
  });

  it('400 on a literal null body (no unhandled throw)', async () => {
    const res = await POST(makeRequest({ raw: 'null' }));
    expect(res.status).toBe(400);
    expect(publishMock).not.toHaveBeenCalled();
  });

  it('400 when identifiers is missing', async () => {
    const res = await POST(makeRequest({ body: {} }));
    expect(res.status).toBe(400);
    expect(publishMock).not.toHaveBeenCalled();
  });

  it('400 when identifiers contains a non-string', async () => {
    const res = await POST(makeRequest({ body: { identifiers: ['ok', 7] } }));
    expect(res.status).toBe(400);
    expect(publishMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/items/publish — happy path', () => {
  it('publishes the caller’s items and returns the changed count', async () => {
    publishMock.mockResolvedValue(2);
    const res = await POST(makeRequest({ body: { identifiers: ['a', 'b'] } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, published: 2 });
    expect(publishMock).toHaveBeenCalledWith('user1', ['a', 'b']);
  });

  it('returns published: 0 when nothing matched the owner (no error)', async () => {
    publishMock.mockResolvedValue(0);
    const res = await POST(makeRequest({ body: { identifiers: ['not-mine'] } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, published: 0 });
  });
});
