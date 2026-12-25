import { describe, expect, it } from 'vitest';
import { describeMailAudit } from './audit-line';

describe('describeMailAudit', () => {
  it('leaves other kinds of record alone', () => {
    expect(describeMailAudit({ action: 'account.role', target: 'x', detail: {} })).toBeNull();
  });
  it('says a test was sent, and to whom', () => {
    expect(describeMailAudit({ action: 'mail.test', target: 'a@example.test', detail: { ok: true } })).toBe('sent a test email to a@example.test');
  });
  it('says why a test was not sent', () => {
    expect(describeMailAudit({ action: 'mail.test', target: 'a@example.test', detail: { ok: false, problem: 'sign-in' } })).toBe(
      'tried to send a test email to a@example.test; it was not sent (the mail server refused the sign-in)',
    );
    expect(describeMailAudit({ action: 'mail.test', target: null, detail: null })).toBe('tried to send a test email to an address; it was not sent');
  });
});
