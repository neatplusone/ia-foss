import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// Replace the server-only seams so the route runs with NO database, NO auth stack, and NO env.
// `isModerationAction` stays REAL (a pure allowlist) so the route's action validation is exercised.
vi.mock('../../lib/roles', () => ({
  requireRole: vi.fn(),
  MODERATION_ROLES: ['admin', 'moderator'],
}));
vi.mock('../../lib/moderation', () => ({
  moderateTakedown: vi.fn(),
  isModerationAction: (v: unknown) =>
    typeof v === 'string' && ['uphold', 'reject', 'revert'].includes(v),
}));

import { requireRole } from '../../lib/roles';
import { moderateTakedown } from '../../lib/moderation';
import { POST } from './route';

const requireRoleMock = requireRole as unknown as Mock;
const moderateMock = moderateTakedown as unknown as Mock;

const APP_URL = 'https://app.example/api/moderation';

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
      : JSON.stringify(opts.body ?? { takedownId: 't1', action: 'uphold' });
  return new Request(APP_URL, { method: 'POST', headers, body });
}

beforeEach(() => {
  requireRoleMock.mockReset();
  moderateMock.mockReset();
  // Default: a signed-in moderator + a successful uphold (individual tests override).
  requireRoleMock.mockResolvedValue({ userId: 'mod1', role: 'moderator', email: 'm@x.test' });
  moderateMock.mockResolvedValue('upheld');
});
afterEach(() => vi.restoreAllMocks());

describe('POST /api/moderation — gates', () => {
  it('rejects a cross-origin request with 403 BEFORE any role/DB work', async () => {
    const res = await POST(makeRequest({ origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expect(requireRoleMock).not.toHaveBeenCalled();
    expect(moderateMock).not.toHaveBeenCalled();
  });

  it('rejects a non-moderator (anon / viewer / uploader) with 403 and mutates nothing', async () => {
    requireRoleMock.mockResolvedValue(null); // requireRole returns null for an under-privileged caller
    const res = await POST(makeRequest());
    expect(res.status).toBe(403);
    expect(moderateMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/moderation — body validation', () => {
  it('400 on a non-JSON body', async () => {
    const res = await POST(makeRequest({ raw: 'not json' }));
    expect(res.status).toBe(400);
    expect(moderateMock).not.toHaveBeenCalled();
  });

  it('400 when takedownId is missing', async () => {
    const res = await POST(makeRequest({ body: { action: 'uphold' } }));
    expect(res.status).toBe(400);
    expect(moderateMock).not.toHaveBeenCalled();
  });

  it('400 on an action not in the allowlist', async () => {
    const res = await POST(makeRequest({ body: { takedownId: 't1', action: 'delete' } }));
    expect(res.status).toBe(400);
    expect(moderateMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/moderation — actions (moderator)', () => {
  it('uphold → 200 and calls moderateTakedown with the actor id', async () => {
    const res = await POST(makeRequest({ body: { takedownId: 't9', action: 'uphold' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: 'upheld' });
    expect(moderateMock).toHaveBeenCalledWith('t9', 'uphold', 'mod1');
  });

  it('reject → 200', async () => {
    moderateMock.mockResolvedValue('rejected');
    const res = await POST(makeRequest({ body: { takedownId: 't1', action: 'reject' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: 'rejected' });
  });

  it('revert → 200', async () => {
    moderateMock.mockResolvedValue('reverted');
    const res = await POST(makeRequest({ body: { takedownId: 't1', action: 'revert' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: 'reverted' });
  });

  it('maps not-found → 404', async () => {
    moderateMock.mockResolvedValue('not-found');
    const res = await POST(makeRequest({ body: { takedownId: 'nope', action: 'uphold' } }));
    expect(res.status).toBe(404);
  });

  it('maps no-item → 409', async () => {
    moderateMock.mockResolvedValue('no-item');
    const res = await POST(makeRequest());
    expect(res.status).toBe(409);
  });

  it('maps invalid transition → 409', async () => {
    moderateMock.mockResolvedValue('invalid');
    const res = await POST(makeRequest({ body: { takedownId: 't1', action: 'revert' } }));
    expect(res.status).toBe(409);
  });

  it('an admin is also allowed', async () => {
    requireRoleMock.mockResolvedValue({ userId: 'admin1', role: 'admin', email: null });
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
  });
});
