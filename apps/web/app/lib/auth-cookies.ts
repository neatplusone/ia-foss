/**
 * Cookie naming for the two origin layouts.
 *
 * Default (three separate sites): Better-Auth's own naming — `__Secure-ia_foss.*` under https.
 *
 * `IA_ORIGIN_ISOLATION=subdomain` (archive.org layout, replay on a SUBDOMAIN of the app's domain):
 * every auth cookie carries the `__Host-` prefix. A host-only cookie already cannot be READ by a
 * sibling subdomain, but a subdomain can still SET a `Domain=<parent>` cookie of the same name and
 * shadow it ("cookie tossing" → the visitor is silently signed in to the attacker's account).
 * Browsers refuse any `__Host-` cookie that has a `Domain` attribute, so the name cannot be forged
 * from another host. `__Host-` needs Secure + Path=/ + no Domain: Better-Auth would prepend
 * `__Secure-` itself, so its own prefixing is turned off and `Secure` is forced instead.
 */
export function authCookieOptions(
  baseUrl: string,
  isolation: string | undefined,
): {
  cookiePrefix: string;
  useSecureCookies?: boolean;
  defaultCookieAttributes?: { secure: boolean; path: string };
} {
  if (isolation === 'subdomain' && baseUrl.startsWith('https://')) {
    return {
      cookiePrefix: '__Host-ia_foss',
      useSecureCookies: false,
      defaultCookieAttributes: { secure: true, path: '/' },
    };
  }
  return { cookiePrefix: 'ia_foss' };
}
