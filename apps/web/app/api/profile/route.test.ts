import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// Replace the server-only seams so the route runs with NO database, NO auth stack, and NO env.
vi.mock('../../lib/session', () => ({ getSession: vi.fn() }));
vi.mock('../../lib/owner-items', () => ({ updateProfile: vi.fn() }));
const setHandleMock = vi.fn();
vi.mock('../../lib/handle-change', () => ({ setHandle: (...a: unknown[]) => setHandleMock(...a) }));
vi.mock('@ia-foss/db', () => ({ getPrisma: () => ({}) }));

import { getSession } from '../../lib/session';
import { updateProfile } from '../../lib/owner-items';
import { POST } from './route';

const getSessionMock = getSession as unknown as Mock;
const updateMock = updateProfile as unknown as Mock;

const APP_URL = 'https://app.example/api/profile';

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
    opts.raw !== undefined ? opts.raw : JSON.stringify(opts.body ?? { name: 'New Name' });
  return new Request(APP_URL, { method: 'POST', headers, body });
}

beforeEach(() => {
  getSessionMock.mockReset();
  updateMock.mockReset();
  getSessionMock.mockResolvedValue({ user: { id: 'user1' } });
  updateMock.mockResolvedValue(undefined);
  setHandleMock.mockReset();
  setHandleMock.mockResolvedValue({ ok: true, changed: true });
});
afterEach(() => vi.restoreAllMocks());

describe('POST /api/profile — gates', () => {
  it('rejects a cross-origin request with 403 before any auth/DB work', async () => {
    const res = await POST(makeRequest({ origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expect(getSessionMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('rejects an anonymous request with 401', async () => {
    getSessionMock.mockResolvedValue(null);
    const res = await POST(makeRequest());
    expect(res.status).toBe(401);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('400 on a non-JSON body', async () => {
    const res = await POST(makeRequest({ raw: 'not json' }));
    expect(res.status).toBe(400);
    expect(updateMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/profile — happy path', () => {
  it('updates the caller’s own profile (name + bio) and returns ok', async () => {
    const res = await POST(makeRequest({ body: { name: 'Ada', bio: 'hi' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(updateMock).toHaveBeenCalledWith('user1', { name: 'Ada', bio: 'hi' });
  });

  it('passes undefined for a field that is not a string (so it is left unchanged)', async () => {
    await POST(makeRequest({ body: { name: 'Ada', bio: 42 } }));
    expect(updateMock).toHaveBeenCalledWith('user1', { name: 'Ada', bio: undefined });
  });
});

describe('POST /api/profile — the page address', () => {
  it('hands the wanted address to the one place that knows the rules', async () => {
    setHandleMock.mockResolvedValue({ ok: true, changed: true });
    const res = await POST(makeRequest({ body: { name: 'Ada', username: '  Ada_L ' } }));
    expect(res.status).toBe(200);
    expect(setHandleMock).toHaveBeenCalledWith('user1', '  Ada_L ');
    expect(updateMock).toHaveBeenCalled();
  });

  it('passes a refusal on and changes nothing else', async () => {
    setHandleMock.mockResolvedValue({ ok: false, status: 409, error: 'That name is already taken.' });
    const res = await POST(makeRequest({ body: { name: 'Ada', username: 'taken' } }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, error: 'That name is already taken.' });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('does not touch the address when none is sent', async () => {
    await POST(makeRequest({ body: { name: 'Ada' } }));
    expect(setHandleMock).not.toHaveBeenCalled();
  });
});
