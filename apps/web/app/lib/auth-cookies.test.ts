import { describe, expect, it } from 'vitest';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { getCookies } from 'better-auth/cookies';
import { authCookieOptions } from './auth-cookies';

/** The session cookie exactly as Better-Auth would issue it for these settings. */
function sessionCookie(baseURL: string, isolation?: string) {
  return getCookies({ baseURL, advanced: authCookieOptions(baseURL, isolation) }).sessionToken;
}

describe('authCookieOptions', () => {
  it('default layout keeps Better-Auth naming (host-only, __Secure- under https)', () => {
    const c = sessionCookie('https://archive.example');
    expect(c.name).toBe('__Secure-ia_foss.session_token');
    expect(c.attributes.domain).toBeUndefined();
    expect(sessionCookie('http://localhost:3000').name).toBe('ia_foss.session_token');
  });

  it('subdomain layout issues a valid __Host- cookie: Secure, Path=/, no Domain', () => {
    const c = sessionCookie('https://archive.example', 'subdomain');
    expect(c.name).toBe('__Host-ia_foss.session_token');
    expect(c.attributes.secure).toBe(true);
    expect(c.attributes.path).toBe('/');
    expect(c.attributes.domain).toBeUndefined();
    expect(c.attributes.httpOnly).toBe(true);
  });

  it('every auth cookie gets the prefix, not only the session', () => {
    const all = getCookies({
      baseURL: 'https://archive.example',
      advanced: authCookieOptions('https://archive.example', 'subdomain'),
    });
    for (const c of Object.values(all)) {
      expect(c.name.startsWith('__Host-')).toBe(true);
      expect(c.attributes.domain).toBeUndefined();
      expect(c.attributes.path ?? '/').toBe('/');
    }
  });

  it('never uses __Host- over plain http (browsers would drop the cookie)', () => {
    expect(sessionCookie('http://localhost:3000', 'subdomain').name).toBe('ia_foss.session_token');
  });

  it('round trip: sign-up issues only __Host- cookies and the session is read back from them', async () => {
    const base = 'https://archive.example';
    const auth = betterAuth({
      baseURL: base,
      secret: 'k'.repeat(40),
      database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
      emailAndPassword: { enabled: true },
      advanced: authCookieOptions(base, 'subdomain'),
    });
    const res = await auth.api.signUpEmail({
      body: { email: 'a@b.test', password: 'password1234', name: 'A' },
      asResponse: true,
    });
    const set = res.headers.getSetCookie();
    expect(set.length).toBeGreaterThan(0);
    for (const c of set) {
      expect(c.startsWith('__Host-')).toBe(true);
      expect(c).toMatch(/; Secure/i);
      expect(c).toMatch(/Path=\//i);
      expect(c).not.toMatch(/Domain=/i);
    }
    const cookie = set.map((c) => c.split(';')[0]).join('; ');
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
    expect(session?.user.email).toBe('a@b.test');
    // The same value under a name a sibling subdomain COULD set is not a session.
    const tossed = await auth.api.getSession({
      headers: new Headers({ cookie: cookie.replace(/__Host-/g, '__Secure-') }),
    });
    expect(tossed).toBeNull();
  });
});
