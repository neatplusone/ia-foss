/**
 * Same-origin (CSRF) guard shared by the app's write routes. A browser fetch always carries an
 * `Origin` header; if present it must name a host this app answers on. An absent Origin falls
 * through (same-site cookie + the route's own auth check still apply), so it cannot bypass auth —
 * modern browsers always send `Origin` on a cross-site state-changing request, so the absent case
 * is same-origin navigations / non-browser clients, which the session cookie already covers.
 *
 * The trusted host set comes ONLY from sources an attacker cannot forge on a cross-site request:
 *   - the host the request actually targeted (`req.url`), set from the `Host` header which `fetch()`
 *     may NOT override (a forbidden header) — on a cross-site attack this is OUR host, not theirs;
 *   - the operator-configured app origin(s) (IA_BASE_URL / BETTER_AUTH_URL / IA_APP_ORIGIN), which a
 *     TLS-terminating reverse proxy deploy MUST set so the PUBLIC host is trusted.
 * It deliberately does NOT include `X-Forwarded-Host`: that header is client-settable (not forbidden
 * to `fetch()`), so trusting it let a cross-site caller send `Origin: evil` + `X-Forwarded-Host: evil`
 * and pass the check — a full CSRF bypass. A proxied deploy advertises its public host via
 * IA_BASE_URL, never via a per-request forwarded header.
 */
function hostOf(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).host;
  } catch {
    return null;
  }
}

function allowedHosts(req: Request): Set<string> {
  const hosts = new Set<string>();
  // The real target host (from the Host header; `fetch()` cannot forge it cross-site).
  const selfHost = hostOf(req.url);
  if (selfHost) hosts.add(selfHost);
  // Operator-configured app origin(s) — the ONLY trusted source of the public host behind a proxy.
  for (const envKey of ['IA_BASE_URL', 'BETTER_AUTH_URL', 'IA_APP_ORIGIN']) {
    const h = hostOf(process.env[envKey]);
    if (h) hosts.add(h);
  }
  return hosts;
}

export function isSameOrigin(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return true;
  const originHost = hostOf(origin);
  if (!originHost) return false;
  return allowedHosts(req).has(originHost);
}

export function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}
