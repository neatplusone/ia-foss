import { afterEach, describe, expect, it, vi } from 'vitest';
import { mailFingerprint, type EngineJob } from './save-jobs';
import { attachableBytes, composeSaveMail, deliver, mailLimitBytes, oneLine, stamp, type MailerDeps } from './save-mailer';

const SITE = 'https://archive.example.org';
const ID = '01JD0000000000000000000000';

const job = (over: Partial<EngineJob> = {}): EngineJob => ({
  id: ID,
  actor: 'user-1',
  url: 'https://example.org/',
  status: 'done',
  created: '2026-11-18T14:00:00Z',
  updated: '2026-11-18T14:01:00Z',
  finished: '2026-11-18T14:01:00Z',
  options: { mail: true },
  pages: [
    { url: 'https://example.org/', state: 'saved', timestamp: '20261118140355', screenshot: true },
    { url: 'https://example.org/a', state: 'saved', timestamp: '20261118140401' },
    { url: 'https://example.org/b', state: 'skipped', reason: 'The site did not answer.' },
  ],
  counts: { total: 3, saved: 2, skipped: 1, waiting: 0 },
  error: null,
  notes: [],
  waiting_until: null,
  mail: { state: 'due', note: null },
  mail_to: mailFingerprint('ann@example.org'),
  wacz_until: '2026-11-25T14:01:00Z',
  lease: 'lease-1',
  ...over,
});

function deps(over: Partial<MailerDeps> = {}) {
  const sent: Parameters<MailerDeps['send']>[0][] = [];
  const reports: [string, string, string, string | undefined][] = [];
  const d: MailerDeps = {
    account: async () => ({ email: 'ann@example.org', emailVerified: true }),
    send: async (m) => void sent.push(m),
    wacz: async () => ({ part: { kind: 'attached' }, file: Buffer.from('PK') }),
    report: async (id, lease, outcome, note) => void reports.push([id, lease, outcome, note]),
    ...over,
  };
  return { d, sent, reports };
}

afterEach(() => vi.unstubAllEnvs());

describe('the text of a results mail', () => {
  it('says what was saved and what was not, with links, in 24-hour UTC', () => {
    const { subject, text } = composeSaveMail(job(), SITE, { kind: 'none' });
    expect(subject).toBe('Your saved page: https://example.org/');
    expect(text).toContain('Saved: 2026-11-18 14:03 (UTC)');
    expect(text).toContain(`View it: ${SITE}/web/20261118140355/https://example.org/`);
    expect(text).toContain(`Screenshot: ${SITE}/api/save/screenshot?url=https%3A%2F%2Fexample.org%2F&ts=20261118140355`);
    expect(text).toContain('Pages it links to: 1 saved, 1 not saved.');
    expect(text).toContain(`${SITE}/web/20261118140401/https://example.org/a`);
    expect(text).toContain('The site did not answer.');
    expect(text).not.toMatch(/user-1|lease|undefined|null/);
  });
  it('says so plainly when the page could not be saved', () => {
    const failed = job({ status: 'failed', error: 'The site did not answer.', pages: [{ url: 'https://example.org/', state: 'skipped' }] });
    const { subject, text } = composeSaveMail(failed, SITE, { kind: 'none' });
    expect(subject).toContain('could not be saved');
    expect(text).toContain('It could not be saved: The site did not answer.');
  });
  it('explains the WACZ: attached, or a link for the account when it is too large', () => {
    const j = job({ options: { mail_wacz: true } });
    expect(composeSaveMail(j, SITE, { kind: 'attached' }).text).toContain('attached as one WACZ file');
    const linked = composeSaveMail(j, SITE, { kind: 'link', href: `${SITE}/api/save/${ID}/wacz`, until: '2026-11-25 14:01' }).text;
    expect(linked).toContain('too large to send by email');
    expect(linked).toContain('until 2026-11-25 14:01 (UTC), signed in to your account');
    expect(linked).toContain(`${SITE}/api/save/${ID}/wacz`);
    expect(linked).not.toContain('?t='); // no token: the link is good only signed in
  });
  it('cannot be made to add header-like or extra lines by a page', () => {
    const nasty = job({
      url: 'https://example.org/\r\nBcc: victim@example.net',
      pages: [{ url: 'https://example.org/\nBcc: x@y', state: 'saved', timestamp: '20261118140355', notes: ['a\r\nb'] }],
    });
    const { subject, text } = composeSaveMail(nasty, SITE, { kind: 'none' });
    expect(subject).not.toMatch(/[\r\n]/);
    expect(text).not.toMatch(/^Bcc:/m);
    expect(oneLine('a\r\n\tb\u2028c')).toBe('a b c');
  });
  it('lists at most a hundred pages of each kind and counts the rest', () => {
    const many = job({
      pages: [
        { url: 'https://example.org/', state: 'saved', timestamp: '20261118140355' },
        ...Array.from({ length: 130 }, (_, i) => ({ url: `https://example.org/p${i}`, state: 'saved' as const, timestamp: '20261118140401' })),
      ],
    });
    expect(composeSaveMail(many, SITE, { kind: 'none' }).text).toContain('... and 30 more.');
  });
  it('formats capture times', () => {
    expect(stamp('20260102030405')).toBe('2026-01-02 03:04');
    expect(stamp('nope')).toBe('');
  });
});

describe('how large a mail may be', () => {
  it('reads megabytes, defaults to 20, and leaves room for the encoding', () => {
    expect(mailLimitBytes({})).toBe(20 * 1024 * 1024);
    expect(mailLimitBytes({ IA_SAVE_WACZ_MAIL_MAX_MB: '5' })).toBe(5 * 1024 * 1024);
    expect(mailLimitBytes({ IA_SAVE_WACZ_MAIL_MAX_MB: 'lots' })).toBe(20 * 1024 * 1024);
    expect(mailLimitBytes({ IA_SAVE_WACZ_MAIL_MAX_MB: '0' })).toBe(0);
    const limit = 20 * 1024 * 1024;
    const file = attachableBytes(limit);
    expect(Math.ceil(file / 3) * 4 * 1.03).toBeLessThan(limit); // base64 with line breaks still fits
    expect(attachableBytes(0)).toBe(0);
  });
});

describe('who gets mail', () => {
  it('sends to the account\'s own confirmed address', async () => {
    const { d, sent, reports } = deps();
    expect(await deliver(job(), d, SITE)).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe('ann@example.org');
    expect(sent[0]!.messageId).toBe(`<save-${ID.toLowerCase()}@archive.example.org>`);
    expect(reports).toEqual([[ID, 'lease-1', 'sent', undefined]]);
  });
  it('sends nothing when the address changed, is unconfirmed, or the account is gone', async () => {
    for (const account of [
      async () => ({ email: 'other@example.org', emailVerified: true }),
      async () => ({ email: 'ann@example.org', emailVerified: false }),
      async () => null,
    ]) {
      const { d, sent, reports } = deps({ account });
      expect(await deliver(job(), d, SITE)).toBe('dropped');
      expect(sent).toHaveLength(0);
      expect(reports[0]![2]).toBe('dropped');
    }
  });
  it('sends nothing for a save made without an account, whatever it claims', async () => {
    for (const j of [job({ actor: 'visitor:abc' }), job({ actor: null }), job({ mail_to: null })]) {
      const { d, sent } = deps();
      expect(await deliver(j, d, SITE)).toBe('dropped');
      expect(sent).toHaveLength(0);
    }
  });
  it('tries again later after a passing failure, and gives up when the mail server says never', async () => {
    const passing = deps({ send: async () => Promise.reject(new Error('connection lost')) });
    expect(await deliver(job(), passing.d, SITE)).toBe('retry');
    expect(passing.reports[0]![2]).toBe('retry');
    const never = deps({ send: async () => Promise.reject(Object.assign(new Error('no such user'), { responseCode: 550 })) });
    expect(await deliver(job(), never.d, SITE)).toBe('dropped');
    const lookup = deps({ account: async () => Promise.reject(new Error('database down')) });
    expect(await deliver(job(), lookup.d, SITE)).toBe('retry');
    expect(lookup.sent).toHaveLength(0);
  });
  it('attaches the WACZ only when it was asked for', async () => {
    const plain = deps();
    await deliver(job(), plain.d, SITE);
    expect(plain.sent[0]!.attachment).toBeUndefined();
    const withFile = deps();
    await deliver(job({ options: { mail_wacz: true } }), withFile.d, SITE);
    expect(withFile.sent[0]!.attachment?.filename).toBe('saved-pages-20261118140355.wacz');
    const tooLarge = deps({ wacz: async () => ({ part: { kind: 'link', href: `${SITE}/api/save/${ID}/wacz`, until: '2026-11-25 14:01' } }) });
    await deliver(job({ options: { mail_wacz: true } }), tooLarge.d, SITE);
    expect(tooLarge.sent[0]!.attachment).toBeUndefined();
    expect(tooLarge.sent[0]!.text).toContain('too large to send by email');
  });
});
