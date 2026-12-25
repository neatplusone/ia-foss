import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../lib/session', () => ({ getSession: vi.fn() }));
vi.mock('../../../lib/owner-items', () => ({ setItemVisibility: vi.fn() }));

import { getSession } from '../../../lib/session';
import { setItemVisibility } from '../../../lib/owner-items';
import { POST } from './route';

const sessionMock = getSession as unknown as Mock;
const setMock = setItemVisibility as unknown as Mock;

function request(body: unknown, origin: string | null = 'https://app.example'): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (origin) headers.origin = origin;
  return new Request('https://app.example/api/items/visibility', { method: 'POST', headers, body: JSON.stringify(body) });
}

beforeEach(() => {
  sessionMock.mockReset().mockResolvedValue({ user: { id: 'u1' } });
  setMock.mockReset().mockResolvedValue({ ok: true, from: 'public', to: 'unlisted', changed: true });
  vi.stubEnv('IA_ITEM_VISIBILITY', '');
});
afterEach(() => vi.unstubAllEnvs());

describe('POST /api/items/visibility', () => {
  it('refuses another site and a signed-out visitor before touching anything', async () => {
    expect((await POST(request({ identifier: 'a', visibility: 'private' }, 'https://evil.example'))).status).toBe(403);
    sessionMock.mockResolvedValue(null);
    expect((await POST(request({ identifier: 'a', visibility: 'private' }))).status).toBe(401);
    expect(setMock).not.toHaveBeenCalled();
  });

  it('accepts only the three visibilities', async () => {
    expect((await POST(request({ identifier: 'a', visibility: 'secret' }))).status).toBe(400);
    expect((await POST(request({ identifier: '', visibility: 'public' }))).status).toBe(400);
    expect(setMock).not.toHaveBeenCalled();
  });

  it('refuses a visibility this archive does not allow', async () => {
    vi.stubEnv('IA_ITEM_VISIBILITY', 'public,private');
    const res = await POST(request({ identifier: 'a', visibility: 'unlisted' }));
    expect(res.status).toBe(403);
    expect(setMock).not.toHaveBeenCalled();
  });

  it('sets it for the signed-in caller and passes a refusal through', async () => {
    const ok = await POST(request({ identifier: 'a', visibility: 'unlisted' }));
    expect(ok.status).toBe(200);
    expect(setMock).toHaveBeenCalledWith('u1', 'a', 'unlisted');
    setMock.mockResolvedValue({ ok: false, status: 451, error: 'unavailable' });
    const no = await POST(request({ identifier: 'a', visibility: 'public' }));
    expect(no.status).toBe(451);
    expect(await no.json()).toEqual({ ok: false, error: 'unavailable' });
  });
});
