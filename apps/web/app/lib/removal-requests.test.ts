import { describe, expect, it } from 'vitest';
import { checkRemovalInput, decisionMail, removalRequestsEnabled, visitorMark } from './removal-requests';

const good = { address: 'example.com/orders/label.pdf', extent: 'page', relation: 'about_me', reason: 'It shows my home address.', contact: '' };

describe('a request to stop showing a saved page', () => {
  it('is on for a public archive, off for a self-hosted one, unless set', () => {
    expect(removalRequestsEnabled({ IA_MODE: 'public' })).toBe(true);
    expect(removalRequestsEnabled({ IA_MODE: 'self-host' })).toBe(false);
    expect(removalRequestsEnabled({})).toBe(false);
    expect(removalRequestsEnabled({ IA_MODE: 'public', IA_REMOVAL_REQUESTS: 'off' })).toBe(false);
    expect(removalRequestsEnabled({ IA_REMOVAL_REQUESTS: 'on' })).toBe(true);
  });
  it('accepts a complete request and trims it', () => {
    expect(checkRemovalInput({ ...good, address: '  https://Example.com/a?b=1 ', contact: ' me@example.org ' })).toEqual({
      ...good, address: 'https://Example.com/a?b=1', contact: 'me@example.org',
    });
    expect(checkRemovalInput({ ...good, extent: undefined })).toMatchObject({ extent: 'page' });
  });
  it('explains what is missing or wrong', () => {
    for (const address of ['', 'not a url', 'localhost', 'javascript:alert(1)', 'ftp://example.com/x', 'x'.repeat(2001) + '.com']) {
      expect(checkRemovalInput({ ...good, address })).toMatch(/web address/);
    }
    expect(checkRemovalInput({ ...good, relation: 'because' })).toMatch(/concerns you/);
    expect(checkRemovalInput({ ...good, extent: 'internet' })).toMatch(/covers/);
    expect(checkRemovalInput({ ...good, reason: 'pls' })).toMatch(/sentence or two/);
    expect(checkRemovalInput({ ...good, reason: 'x'.repeat(2001) })).toMatch(/too long/);
    expect(checkRemovalInput({ ...good, contact: 'not-an-email' })).toMatch(/email/);
    expect(checkRemovalInput({ address: 5, reason: {}, relation: [] } as never)).toMatch(/web address/);
  });
  it('remembers where a request came from only as a fingerprint', () => {
    const a = visitorMark('visitor:203.0.113.9', 's'.repeat(40));
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toContain('203');
    expect(visitorMark('visitor:203.0.113.9', 's'.repeat(40))).toBe(a);
    expect(visitorMark('visitor:203.0.113.10', 's'.repeat(40))).not.toBe(a);
  });
  it('tells the requester the decision without repeating what they wrote', () => {
    const m = decisionMail('My Archive', 'example.com/a\r\nBcc: x@y.example', 'accepted');
    expect(m.subject).toBe('My Archive: your removal request');
    expect(m.text).toContain('example.com/a Bcc: x@y.example');
    expect(m.text).toMatch(/has been accepted/);
    expect(decisionMail('A', 'x.example', 'declined').text).toMatch(/was not accepted/);
  });
});
