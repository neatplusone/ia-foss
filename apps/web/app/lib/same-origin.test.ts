import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isSameOrigin } from './same-origin';

/**
 * CSRF guard tests. The security-critical case is #spoof: a cross-site caller setting
 * `X-Forwarded-Host` to match its forged `Origin` must NOT pass (that header is client-settable
 * and was previously trusted — a full CSRF bypass across every write route).
 */
function req(url: string, headers: Record<string, string>): Request {
  return new Request(url, { method: 'POST', headers });
}

describe('isSameOrigin', () => {
  const SAVED = { ...process.env };
  beforeEach(() => {
    delete process.env.IA_BASE_URL;
    delete process.env.BETTER_AUTH_URL;
    delete process.env.IA_APP_ORIGIN;
  });
  afterEach(() => {
    process.env = { ...SAVED };
  });

  it('allows a same-origin request (Origin host == the host the request targeted)', () => {
    expect(
      isSameOrigin(req('https://ia.example.org/api/x', { origin: 'https://ia.example.org' })),
    ).toBe(true);
  });

  it('rejects a cross-origin request', () => {
    expect(
      isSameOrigin(req('https://ia.example.org/api/x', { origin: 'https://evil.example.com' })),
    ).toBe(false);
  });

  it('rejects an X-Forwarded-Host spoof matching a forged Origin (the CSRF bypass guard)', () => {
    // Attacker page: browser sets Origin to the attacker's site; fetch() adds X-Forwarded-Host.
    // The request still TARGETS our host (req.url), so it must be rejected.
    expect(
      isSameOrigin(
        req('https://ia.example.org/api/x', {
          origin: 'https://evil.example.com',
          'x-forwarded-host': 'evil.example.com',
        }),
      ),
    ).toBe(false);
  });

  it('allows the operator-configured public origin (proxied deploy sets IA_BASE_URL)', () => {
    process.env.IA_BASE_URL = 'https://ia.example.org';
    // Behind a TLS-terminating proxy req.url may carry the internal host; the configured public
    // host is what makes the legit browser Origin pass.
    expect(
      isSameOrigin(req('http://127.0.0.1:3000/api/x', { origin: 'https://ia.example.org' })),
    ).toBe(true);
  });

  it('does NOT trust X-Forwarded-Host even when IA_BASE_URL is set', () => {
    process.env.IA_BASE_URL = 'https://ia.example.org';
    expect(
      isSameOrigin(
        req('http://127.0.0.1:3000/api/x', {
          origin: 'https://evil.example.com',
          'x-forwarded-host': 'evil.example.com',
        }),
      ),
    ).toBe(false);
  });

  it('allows an absent Origin (same-site cookie + route auth still apply)', () => {
    expect(isSameOrigin(req('https://ia.example.org/api/x', {}))).toBe(true);
  });

  it('rejects a malformed Origin header', () => {
    expect(isSameOrigin(req('https://ia.example.org/api/x', { origin: 'not-a-url' }))).toBe(false);
  });
});
