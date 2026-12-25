import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// The route, the role check and the account rules are all REAL here; only the session, the
// database (a small in-memory stand-in) and the making of upload keys are replaced.
interface Row {
  id: string;
  role: string;
  email: string;
  emailVerified: boolean;
  mayImport: boolean;
}
const rows = new Map<string, Row>();
const audit: Array<{ actor: string; action: string; target: string; detail: Record<string, unknown> }> = [];
const tx = {
  $executeRaw: async () => 1,
  user: {
    findUnique: async ({ where }: { where: { id: string } }) => {
      const row = rows.get(where.id);
      return row ? { ...row } : null;
    },
    update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
      Object.assign(rows.get(where.id)!, data);
    },
  },
  auditLog: { create: async ({ data }: { data: (typeof audit)[number] }) => void audit.push(data) },
};
vi.mock('@ia-foss/db', () => ({
  getPrisma: () => ({ ...tx, $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) }),
}));
vi.mock('../../../../lib/session', () => ({ getSession: vi.fn() }));
vi.mock('../../../../lib/keypair', () => ({ provisionVerifiedUser: vi.fn() }));

import { getSession } from '../../../../lib/session';
import { provisionVerifiedUser } from '../../../../lib/keypair';
import { POST } from './route';

const sessionMock = getSession as unknown as Mock;
const provisionMock = provisionVerifiedUser as unknown as Mock;

function makeRequest(opts: { origin?: string | null; body?: unknown; raw?: string } = {}): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const origin = opts.origin === undefined ? 'https://app.example' : opts.origin;
  if (origin) headers.origin = origin;
  return new Request('https://app.example/api/admin/users/confirm', {
    method: 'POST',
    headers,
    body: opts.raw !== undefined ? opts.raw : JSON.stringify(opts.body ?? {}),
  });
}

const signIn = (id: string | null) =>
  sessionMock.mockResolvedValue(id ? { user: { id, email: rows.get(id)?.email ?? null } } : null);

beforeEach(() => {
  rows.clear();
  audit.length = 0;
  sessionMock.mockReset();
  provisionMock.mockReset().mockResolvedValue(null);
  const add = (id: string, role: string, emailVerified = true) =>
    rows.set(id, { id, role, email: `${id}@x.test`, emailVerified, mayImport: false });
  add('o1', 'owner');
  add('a1', 'admin');
  add('a2', 'admin', false);
  add('m1', 'moderator');
  add('u1', 'uploader');
  add('new', 'viewer', false);
});

describe('POST /api/admin/users/confirm — who may', () => {
  it('blocks a request from another site before anything else', async () => {
    signIn('o1');
    const res = await POST(makeRequest({ origin: 'https://evil.example', body: { userId: 'new' } }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/Cross-origin/);
    expect(sessionMock).not.toHaveBeenCalled();
    expect(rows.get('new')!.emailVerified).toBe(false);
  });

  it.each([
    ['a visitor who is not signed in', null],
    ['an ordinary member', 'u1'],
    ['a moderator', 'm1'],
    ['the unconfirmed person themselves', 'new'],
  ])('refuses %s', async (_who, id) => {
    signIn(id);
    const res = await POST(makeRequest({ body: { userId: 'new' } }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('Only administrators and owners can manage accounts.');
    expect(rows.get('new')!.emailVerified).toBe(false);
    expect(audit).toHaveLength(0);
    expect(provisionMock).not.toHaveBeenCalled();
  });

  it.each(['a1', 'o1'])('lets %s confirm an ordinary account, and records it', async (id) => {
    signIn(id);
    const res = await POST(makeRequest({ body: { userId: 'new' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, changed: true });
    expect(rows.get('new')).toMatchObject({ emailVerified: true, email: 'new@x.test' });
    expect(audit).toEqual([
      { actor: id, action: 'account.confirm', target: 'new', detail: { email: 'new@x.test', by: `${id}@x.test`, source: 'ui' } },
    ]);
    expect(provisionMock).toHaveBeenCalledTimes(1);
    expect(provisionMock.mock.calls[0]![0]).toBe('new');
  });

  it('an administrator cannot confirm another administrator; an owner can', async () => {
    signIn('a1');
    const refused = await POST(makeRequest({ body: { userId: 'a2' } }));
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toBe('Only an owner can change an administrator or an owner.');
    expect(rows.get('a2')!.emailVerified).toBe(false);
    expect(audit).toHaveLength(0);

    signIn('o1');
    expect((await POST(makeRequest({ body: { userId: 'a2' } }))).status).toBe(200);
    expect(rows.get('a2')!.emailVerified).toBe(true);
  });
});

describe('POST /api/admin/users/confirm — what it does', () => {
  it('does nothing, and records nothing, for an account that is already confirmed', async () => {
    signIn('a1');
    const res = await POST(makeRequest({ body: { userId: 'u1' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, changed: false });
    expect(audit).toHaveLength(0);
    expect(provisionMock).not.toHaveBeenCalled();
  });

  it('confirming twice records it once', async () => {
    signIn('a1');
    await POST(makeRequest({ body: { userId: 'new' } }));
    const again = await POST(makeRequest({ body: { userId: 'new' } }));
    expect(await again.json()).toEqual({ ok: true, changed: false });
    expect(audit).toHaveLength(1);
    expect(provisionMock).toHaveBeenCalledTimes(1);
  });

  it('reports an account that does not exist', async () => {
    signIn('a1');
    const res = await POST(makeRequest({ body: { userId: 'gone' } }));
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('That account no longer exists.');
    expect(audit).toHaveLength(0);
  });

  it('never changes an address or a role, whatever else is sent', async () => {
    signIn('o1');
    const res = await POST(
      makeRequest({ body: { userId: 'new', email: 'other@evil.test', role: 'owner', emailVerified: false, mayImport: true } }),
    );
    expect(res.status).toBe(200);
    expect(rows.get('new')).toEqual({ id: 'new', role: 'viewer', email: 'new@x.test', emailVerified: true, mayImport: false });
  });

  it('still confirms when the upload keys cannot be made just then', async () => {
    signIn('a1');
    provisionMock.mockRejectedValue(new Error('no secret'));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await POST(makeRequest({ body: { userId: 'new' } }));
    quiet.mockRestore();
    expect(res.status).toBe(200);
    expect(rows.get('new')!.emailVerified).toBe(true);
    expect(audit).toHaveLength(1);
  });

  it('asks for an account when none is named, and refuses a body that is not an object', async () => {
    signIn('a1');
    expect((await POST(makeRequest({ body: {} }))).status).toBe(400);
    expect((await POST(makeRequest({ body: { userId: ['new'] } }))).status).toBe(400);
    expect((await POST(makeRequest({ body: { userId: 'x'.repeat(65) } }))).status).toBe(400);
    expect((await POST(makeRequest({ raw: '[1]' }))).status).toBe(400);
    expect((await POST(makeRequest({ raw: '{nope' }))).status).toBe(400);
    expect(audit).toHaveLength(0);
  });
});
