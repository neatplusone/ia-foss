import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// No database, no sign-in stack, no mail server: the route's own rules are what is under test.
// The address check and the per-administrator limit stay REAL.
const auditCreate = vi.fn();
vi.mock('@ia-foss/db', () => ({ getPrisma: () => ({ auditLog: { create: auditCreate } }) }));
vi.mock('../../../../lib/roles', () => ({ requireRole: vi.fn(), ADMIN_ROLES: ['owner', 'admin'] }));
vi.mock('../../../../lib/mail', async (original) => ({
  ...(await original<typeof import('../../../../lib/mail')>()),
  mailConfigured: vi.fn(),
  sendTestMail: vi.fn(),
}));

import { requireRole } from '../../../../lib/roles';
import { mailConfigured, sendTestMail, TEST_MAIL_PER_MINUTE } from '../../../../lib/mail';
import { POST } from './route';

const requireRoleMock = requireRole as unknown as Mock;
const configuredMock = mailConfigured as unknown as Mock;
const sendMock = sendTestMail as unknown as Mock;

function makeRequest(opts: { origin?: string | null; body?: unknown; raw?: string } = {}): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const origin = opts.origin === undefined ? 'https://app.example' : opts.origin;
  if (origin) headers.origin = origin;
  return new Request('https://app.example/api/admin/mail/test', {
    method: 'POST',
    headers,
    body: opts.raw !== undefined ? opts.raw : JSON.stringify(opts.body ?? {}),
  });
}

let n = 0;
/** A fresh administrator for each test, so the limit of one test never reaches the next. */
function asAdmin(role: 'admin' | 'owner' = 'admin', email: string | null = 'boss@archive.test') {
  const who = { userId: `admin-${++n}`, role, email };
  requireRoleMock.mockResolvedValue(who);
  return who;
}

beforeEach(() => {
  requireRoleMock.mockReset();
  configuredMock.mockReset().mockReturnValue(true);
  sendMock.mockReset().mockResolvedValue({ ok: true, message: 'The mail server accepted the message.' });
  auditCreate.mockReset().mockResolvedValue({});
});

describe('POST /api/admin/mail/test — who may', () => {
  it('blocks a request from another site before anything else', async () => {
    const res = await POST(makeRequest({ origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expect(requireRoleMock).not.toHaveBeenCalled();
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('refuses a visitor who is not signed in, and an ordinary member or moderator', async () => {
    // requireRole(ADMIN_ROLES) answers null for all of them; the real rule is tested in roles.test.ts
    requireRoleMock.mockResolvedValue(null);
    const res = await POST(makeRequest({ body: { to: 'x@example.test' } }));
    expect(res.status).toBe(403);
    expect(requireRoleMock).toHaveBeenCalledWith(['owner', 'admin']);
    expect(sendMock).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it.each(['admin', 'owner'] as const)('lets an %s send to their own address by default', async (role) => {
    const who = asAdmin(role);
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, to: 'boss@archive.test' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(sendMock).toHaveBeenCalledWith('boss@archive.test');
    expect(auditCreate).toHaveBeenCalledWith({
      data: { actor: who.userId, action: 'mail.test', target: 'boss@archive.test', detail: { ok: true, ownAddress: true } },
    });
  });

  it('accepts an empty body as "my own address"', async () => {
    asAdmin();
    const res = await POST(makeRequest({ raw: '' }));
    expect(res.status).toBe(200);
    expect(sendMock).toHaveBeenCalledWith('boss@archive.test');
  });
});

describe('POST /api/admin/mail/test — the address', () => {
  it('sends to another address when one is given', async () => {
    const who = asAdmin();
    const res = await POST(makeRequest({ body: { to: ' Friend@Example.test ' } }));
    expect(res.status).toBe(200);
    expect(sendMock).toHaveBeenCalledWith('friend@example.test');
    expect(auditCreate.mock.calls[0]![0].data).toMatchObject({ actor: who.userId, target: 'friend@example.test', detail: { ok: true, ownAddress: false } });
  });

  it.each([
    'not-an-address',
    'a@example.test, b@example.test',
    'Name <a@example.test>',
    'a@example.test\r\nBcc: b@example.test',
    `${'a'.repeat(260)}@example.test`,
  ])('refuses %j and sends nothing', async (to) => {
    asAdmin();
    const res = await POST(makeRequest({ body: { to } }));
    expect(res.status).toBe(400);
    expect(sendMock).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('refuses an address that is not text, and a body that is not an object', async () => {
    asAdmin();
    expect((await POST(makeRequest({ body: { to: ['a@example.test'] } }))).status).toBe(400);
    expect((await POST(makeRequest({ raw: '[1]' }))).status).toBe(400);
    expect((await POST(makeRequest({ raw: '{nope' }))).status).toBe(400);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('asks for an address when the account has none', async () => {
    asAdmin('admin', null);
    const res = await POST(makeRequest());
    expect(res.status).toBe(400);
    expect(sendMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/mail/test — sending', () => {
  it('sends nothing when mail is not set up', async () => {
    asAdmin();
    configuredMock.mockReturnValue(false);
    const res = await POST(makeRequest());
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/not set up/);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('passes on why a message was not sent, and records the reason but not the wording', async () => {
    asAdmin();
    sendMock.mockResolvedValue({ ok: false, problem: 'sign-in', message: 'The mail server refused the sign-in.' });
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false, message: 'The mail server refused the sign-in.' });
    expect(auditCreate.mock.calls[0]![0].data.detail).toEqual({ ok: false, problem: 'sign-in', ownAddress: true });
  });

  it('says so when the attempt could not be recorded', async () => {
    asAdmin();
    auditCreate.mockRejectedValue(new Error('db down'));
    const res = await POST(makeRequest());
    expect(res.status).toBe(500);
    expect((await res.json()).error).toMatch(/activity record/);
  });

  it(`stops one administrator after ${TEST_MAIL_PER_MINUTE} in a minute, without stopping another`, async () => {
    asAdmin();
    for (let i = 0; i < TEST_MAIL_PER_MINUTE; i++) expect((await POST(makeRequest())).status).toBe(200);
    const res = await POST(makeRequest());
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(sendMock).toHaveBeenCalledTimes(TEST_MAIL_PER_MINUTE);
    asAdmin();
    expect((await POST(makeRequest())).status).toBe(200);
  });

  it('does not count refused addresses against the limit', async () => {
    asAdmin();
    for (let i = 0; i < TEST_MAIL_PER_MINUTE + 2; i++) expect((await POST(makeRequest({ body: { to: 'nope' } }))).status).toBe(400);
    expect((await POST(makeRequest())).status).toBe(200);
  });
});
