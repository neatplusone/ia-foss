import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  choicesFor,
  jobView,
  mailFingerprint,
  mayOpen,
  signSaveToken,
  verifySaveToken,
  type EngineJob,
} from './save-jobs';

const ID = '01JD0000000000000000000000';
const OTHER = '01JD0000000000000000000001';

const job = (over: Partial<EngineJob> = {}): EngineJob => ({
  id: ID,
  actor: 'user-1',
  url: 'https://example.org/',
  status: 'done',
  created: '2026-11-18T14:00:00Z',
  updated: '2026-11-18T14:01:00Z',
  finished: '2026-11-18T14:01:00Z',
  options: { outlinks: true },
  pages: [{ url: 'https://example.org/', state: 'saved', timestamp: '20261118140000' }],
  counts: { total: 1, saved: 1, skipped: 0, waiting: 0 },
  error: null,
  notes: [],
  waiting_until: null,
  mail: null,
  mail_to: 'abc',
  wacz_until: '2026-11-25T14:01:00Z',
  ...over,
});

afterEach(() => vi.unstubAllEnvs());

describe('choicesFor', () => {
  const engine = { outlinks: true, outlinksMax: 100, screenshot: true, adBlocker: true, waczDays: 7 };
  it('hides the email options when mail is not set up, whoever asks', () => {
    vi.stubEnv('SMTP_HOST', '');
    expect(choicesFor(engine, { signedIn: true, emailVerified: true }).mail).toBe(false);
  });
  it('gives someone who is not signed in the plain save, and names what an account adds here', () => {
    vi.stubEnv('SMTP_HOST', 'mail.example.org');
    const guest = choicesFor(engine, { signedIn: false, emailVerified: false });
    expect([guest.outlinks, guest.screenshot, guest.adBlocker, guest.keep, guest.mail]).toEqual([false, false, false, false, false]);
    expect(guest.withAccount).toEqual([
      'Save outlinks', 'Save screenshot', 'Save also in my web archive', 'Email me the results', 'Email me a WACZ file with the results',
    ]);
    vi.stubEnv('SMTP_HOST', '');
    expect(choicesFor({ ...engine, screenshot: false }, { signedIn: false, emailVerified: false }).withAccount).toEqual([
      'Save outlinks', 'Save also in my web archive',
    ]);
    expect(choicesFor(engine, { signedIn: true, emailVerified: true }).withAccount).toEqual([]);
  });
  it('offers email only to a signed-in person with a confirmed address', () => {
    vi.stubEnv('SMTP_HOST', 'mail.example.org');
    expect(choicesFor(engine, { signedIn: true, emailVerified: true }).mail).toBe(true);
    expect(choicesFor(engine, { signedIn: true, emailVerified: false }).mail).toBe(false);
    expect(choicesFor(engine, { signedIn: false, emailVerified: false }).mail).toBe(false);
    expect(choicesFor(engine, { signedIn: false, emailVerified: true }).mail).toBe(false);
  });
  it('offers "my web archive" to people with an account only', () => {
    expect(choicesFor(engine, { signedIn: false, emailVerified: false }).keep).toBe(false);
    expect(choicesFor(engine, { signedIn: true, emailVerified: false }).keep).toBe(true);
  });
  it('never offers the ad blocker switch without the screenshot service', () => {
    const c = choicesFor({ ...engine, screenshot: false }, { signedIn: true, emailVerified: true });
    expect(c.screenshot).toBe(false);
    expect(c.adBlocker).toBe(false);
  });
});

describe('save link tokens', () => {
  it('accepts its own token and nothing else', () => {
    const now = 1_800_000_000_000;
    const t = signSaveToken('save-job', ID, 60, now);
    expect(verifySaveToken('save-job', ID, t, now)).toBe(true);
    expect(verifySaveToken('save-wacz', ID, t, now)).toBe(false); // another purpose
    expect(verifySaveToken('save-job', OTHER, t, now)).toBe(false); // another save
    expect(verifySaveToken('save-job', ID, t, now + 61_000)).toBe(false); // too late
    const [exp, mac] = t.split('.');
    expect(verifySaveToken('save-job', ID, `${Number(exp) + 3600}.${mac}`, now)).toBe(false); // stretched
    for (const bad of [null, undefined, '', 'x', '1.2.3', `${exp}.`, `.${mac}`, 'a'.repeat(500)]) {
      expect(verifySaveToken('save-job', ID, bad, now)).toBe(false);
    }
  });
});

describe('mayOpen', () => {
  it('opens an account\'s save to that account only, token or not', () => {
    const t = signSaveToken('save-job', ID, 60);
    expect(mayOpen(job(), { userId: 'user-1' }, 'save-job', null)).toBe(true);
    expect(mayOpen(job(), { userId: 'user-2' }, 'save-job', t)).toBe(false);
    expect(mayOpen(job(), { userId: null }, 'save-job', t)).toBe(false);
  });
  it('opens a visitor\'s save only with the right token', () => {
    const guest = job({ actor: 'visitor:abc' });
    expect(mayOpen(guest, { userId: null }, 'save-job', signSaveToken('save-job', ID, 60))).toBe(true);
    expect(mayOpen(guest, { userId: 'user-2' }, 'save-job', null)).toBe(false);
    expect(mayOpen(guest, { userId: null }, 'save-wacz', signSaveToken('save-job', ID, 60))).toBe(false);
    expect(mayOpen(job({ actor: null }), { userId: null }, 'save-job', null)).toBe(false);
  });
});

describe('jobView', () => {
  it('shows nothing about who made the save or where mail goes', () => {
    const v = jobView(job({ mail: { state: 'due', note: null }, lease: 'L' }), 'tok en') as unknown as Record<string, unknown>;
    expect(v.actor).toBeUndefined();
    expect(v.mail_to).toBeUndefined();
    expect(v.lease).toBeUndefined();
    expect(JSON.stringify(v)).not.toContain('user-1');
    expect(v.wacz).toEqual({ href: `/api/save/${ID}/wacz?t=tok%20en`, until: '2026-11-25T14:01:00Z' });
    expect(jobView(job({ wacz_until: null })).wacz).toBeNull();
  });
});

describe('mailFingerprint', () => {
  it('is the same for the same address and different for another', () => {
    expect(mailFingerprint(' Ann@Example.org ')).toBe(mailFingerprint('ann@example.org'));
    expect(mailFingerprint('ann@example.org')).not.toBe(mailFingerprint('bob@example.org'));
    expect(mailFingerprint('ann@example.org')).not.toContain('ann');
  });
});
