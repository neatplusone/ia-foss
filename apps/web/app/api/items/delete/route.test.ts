import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../lib/session', () => ({ getSession: vi.fn() }));
vi.mock('../../../lib/admin-items', async (orig) => ({
  ...(await orig<typeof import('../../../lib/admin-items')>()),
  deleteItems: vi.fn(),
}));

import { getSession } from '../../../lib/session';
import { adminItemsCall, deleteItems } from '../../../lib/admin-items';
import { POST } from './route';

const session = getSession as unknown as Mock;
const del = deleteItems as unknown as Mock;
const req = (body: unknown, origin: string | null = 'https://app.example') =>
  new Request('https://app.example/api/items/delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  session.mockReset().mockResolvedValue({ user: { id: 'alice' } });
  del.mockReset().mockResolvedValue({ status: 200, body: { ok: true, deleted: 1, size: '1 KB' } });
});

describe('POST /api/items/delete', () => {
  it('refuses another site, and a visitor who is not signed in, before anything else', async () => {
    expect((await POST(req({ identifiers: ['book'] }, 'https://evil.example'))).status).toBe(403);
    session.mockResolvedValue(null);
    expect((await POST(req({ identifiers: ['book'] }))).status).toBe(401);
    expect(del).not.toHaveBeenCalled();
  });

  it('asks as the signed-in person, never as someone named in the request', async () => {
    const res = await POST(req({ identifiers: ['book', 'book'], actorId: 'admin', userId: 'admin' }));
    expect(res.status).toBe(200);
    expect(del).toHaveBeenCalledWith('alice', ['book']);
  });

  it('refuses names that are not item names, and an empty choice', async () => {
    expect((await POST(req({ identifiers: ['../etc'] }))).status).toBe(400);
    expect((await POST(req({ identifiers: [] }))).status).toBe(400);
    expect((await POST(req({}))).status).toBe(400);
    expect(del).not.toHaveBeenCalled();
  });

  it('passes on why nothing was deleted', async () => {
    del.mockResolvedValue({ status: 409, body: { ok: false, error: 'Nothing was deleted.', refused: [{ identifier: 'book', reason: 'x' }] } });
    const res = await POST(req({ identifiers: ['book'] }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, refused: [{ identifier: 'book' }] });
  });
});

describe('the signed call to the items service', () => {
  it('is not made at all when the shared secret is missing', async () => {
    const fetchImpl = vi.fn();
    const out = await adminItemsCall('delete', { actorId: 'a', identifiers: ['book'] }, fetchImpl as unknown as typeof fetch, {});
    expect(out.status).toBe(503);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
