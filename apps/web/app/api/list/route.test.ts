import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// Replace the server-only seams so the route runs with NO database, NO auth stack, and NO env. The
// same-origin guard is NOT mocked — it is the security-critical part, so the tests drive the REAL
// `isSameOrigin` with Origin headers (matching the request host = same-origin, anything else = cross).
vi.mock('../../lib/session', () => ({ getSession: vi.fn() }));
vi.mock('../../lib/stats', () => ({ listsEnabled: vi.fn() }));
vi.mock('../../lib/lists', () => ({
  createList: vi.fn(),
  addItemToList: vi.fn(),
  removeItemFromList: vi.fn(),
  LIST_TITLE_MAX: 150,
  LIST_DESCRIPTION_MAX: 2000,
}));

import { getSession } from '../../lib/session';
import { listsEnabled } from '../../lib/stats';
import { createList, addItemToList, removeItemFromList } from '../../lib/lists';
import { POST } from './route';

const getSessionMock = getSession as unknown as Mock;
const listsEnabledMock = listsEnabled as unknown as Mock;
const createMock = createList as unknown as Mock;
const addMock = addItemToList as unknown as Mock;
const removeMock = removeItemFromList as unknown as Mock;

const APP_URL = 'https://app.example/api/list';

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
    opts.raw !== undefined
      ? opts.raw
      : JSON.stringify(opts.body ?? { action: 'add', listId: 'L1', identifier: 'demo' });
  return new Request(APP_URL, { method: 'POST', headers, body });
}

beforeEach(() => {
  getSessionMock.mockReset();
  listsEnabledMock.mockReset();
  createMock.mockReset();
  addMock.mockReset();
  removeMock.mockReset();
  // Default: lists ON + a signed-in user (individual tests override as needed).
  listsEnabledMock.mockReturnValue(true);
  getSessionMock.mockResolvedValue({ user: { id: 'user1' } });
  createMock.mockResolvedValue({ id: 'L9', title: 'New', description: null, itemCount: 0 });
  addMock.mockResolvedValue('added');
  removeMock.mockResolvedValue('removed');
});
afterEach(() => vi.restoreAllMocks());

describe('POST /api/list — gates', () => {
  it('rejects a cross-origin request with 403 before any toggle/auth/DB work', async () => {
    const res = await POST(makeRequest({ origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expect(listsEnabledMock).not.toHaveBeenCalled();
    expect(getSessionMock).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
  });

  it('returns 404 (feature disabled) when IA_ENABLE_LISTS is off, before auth', async () => {
    listsEnabledMock.mockReturnValue(false);
    const res = await POST(makeRequest());
    expect(res.status).toBe(404);
    expect(getSessionMock).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
  });

  it('rejects an anonymous request with 401', async () => {
    getSessionMock.mockResolvedValue(null);
    const res = await POST(makeRequest());
    expect(res.status).toBe(401);
    expect(addMock).not.toHaveBeenCalled();
  });

  it('allows an absent Origin (same-site / non-browser) through to the session check', async () => {
    const res = await POST(makeRequest({ origin: null, body: { action: 'add', listId: 'L1', identifier: 'demo' } }));
    expect(res.status).toBe(200);
    expect(addMock).toHaveBeenCalledWith('user1', 'L1', 'demo');
  });
});

describe('POST /api/list — body validation', () => {
  it('400 on a non-JSON body', async () => {
    const res = await POST(makeRequest({ raw: 'not json' }));
    expect(res.status).toBe(400);
  });

  it('400 on an unknown action', async () => {
    const res = await POST(makeRequest({ body: { action: 'nope' } }));
    expect(res.status).toBe(400);
  });

  it('400 when create has no title', async () => {
    const res = await POST(makeRequest({ body: { action: 'create', title: '  ' } }));
    expect(res.status).toBe(400);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('400 when add has no listId', async () => {
    const res = await POST(makeRequest({ body: { action: 'add', identifier: 'demo' } }));
    expect(res.status).toBe(400);
    expect(addMock).not.toHaveBeenCalled();
  });

  it('400 when add has no identifier', async () => {
    const res = await POST(makeRequest({ body: { action: 'add', listId: 'L1' } }));
    expect(res.status).toBe(400);
    expect(addMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/list — create', () => {
  it('creates a list (trimmed title/description) and returns its summary', async () => {
    createMock.mockResolvedValue({ id: 'L9', title: 'Mix', description: 'notes', itemCount: 0 });
    const res = await POST(
      makeRequest({ body: { action: 'create', title: '  Mix  ', description: '  notes  ' } }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      list: { id: 'L9', title: 'Mix', description: 'notes', itemCount: 0 },
      inList: false,
    });
    expect(createMock).toHaveBeenCalledWith('user1', 'Mix', 'notes');
  });

  it('create + add in one call when an identifier is supplied (atomic for the popover)', async () => {
    createMock.mockResolvedValue({ id: 'L9', title: 'Mix', description: null, itemCount: 0 });
    addMock.mockResolvedValue('added');
    const res = await POST(
      makeRequest({ body: { action: 'create', title: 'Mix', identifier: 'demo' } }),
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { ok: boolean; list: { itemCount: number }; inList: boolean };
    expect(data.inList).toBe(true);
    expect(data.list.itemCount).toBe(1);
    expect(addMock).toHaveBeenCalledWith('user1', 'L9', 'demo');
  });
});

describe('POST /api/list — add / remove', () => {
  it('adds an item and returns the outcome', async () => {
    addMock.mockResolvedValue('added');
    const res = await POST(makeRequest({ body: { action: 'add', listId: 'L1', identifier: ' demo ' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: 'added', inList: true });
    expect(addMock).toHaveBeenCalledWith('user1', 'L1', 'demo');
  });

  it('removes an item and returns the outcome', async () => {
    removeMock.mockResolvedValue('removed');
    const res = await POST(makeRequest({ body: { action: 'remove', listId: 'L1', identifier: 'demo' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: 'removed', inList: false });
    expect(removeMock).toHaveBeenCalledWith('user1', 'L1', 'demo');
  });

  it('404 "No such list." for a list the caller does not own (no-list)', async () => {
    addMock.mockResolvedValue('no-list');
    const res = await POST(makeRequest({ body: { action: 'add', listId: 'LX', identifier: 'demo' } }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: 'No such list.' });
  });

  it('404 for an unknown item (no-item)', async () => {
    addMock.mockResolvedValue('no-item');
    const res = await POST(makeRequest({ body: { action: 'add', listId: 'L1', identifier: 'ghost' } }));
    expect(res.status).toBe(404);
  });

  it('is idempotent: a duplicate add still reports inList true', async () => {
    addMock.mockResolvedValue('duplicate');
    const res = await POST(makeRequest({ body: { action: 'add', listId: 'L1', identifier: 'demo' } }));
    expect(await res.json()).toEqual({ ok: true, outcome: 'duplicate', inList: true });
  });
});
