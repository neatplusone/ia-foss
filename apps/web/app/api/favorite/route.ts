/**
 * Favorite (star) toggle — `POST /api/favorite`, SAME-ORIGIN, SERVER-SIDE ONLY.
 *
 * Mirrors `app/api/upload/route.ts`: an `isSameOrigin` CSRF gate runs FIRST, then the Better-Auth
 * session is required (anonymous ⇒ 401). This keeps the write on APP_ORIGIN — the browser never
 * talks to the ITEMS API cross-origin with the session cookie (CONTRACT §5, 3-origin isolation);
 * the star row lives in the shared `items.favorite` table, written here via Prisma.
 *
 * Body: `{ identifier: string, favorite: boolean }`. Response: `{ favorited, favorites }`.
 * Gated by `IA_STATS_FAVORITES` — when the operator has favorites off, the feature does not exist
 * (404), so no star is ever written on a privacy-respecting instance.
 */
import { getSession } from '../../lib/session';
import { getStatsToggles } from '../../lib/stats';
import { setFavorite } from '../../lib/favorites';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

// --- CSRF / same-origin guard (identical posture to app/api/upload/route.ts) --------------------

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
  const selfHost = hostOf(req.url);
  if (selfHost) hosts.add(selfHost);
  const forwarded = req.headers.get('x-forwarded-host');
  if (forwarded) hosts.add(forwarded);
  for (const envKey of ['IA_BASE_URL', 'BETTER_AUTH_URL', 'IA_APP_ORIGIN']) {
    const h = hostOf(process.env[envKey]);
    if (h) hosts.add(h);
  }
  return hosts;
}

/** A browser fetch always carries `Origin`; if present it must name a host this app answers on.
 *  An absent `Origin` falls through to the SameSite cookie + session check, so it cannot bypass auth. */
function isSameOrigin(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return true;
  const originHost = hostOf(origin);
  if (!originHost) return false;
  return allowedHosts(req).has(originHost);
}

// --- handler -----------------------------------------------------------------------------------

export async function POST(req: Request): Promise<Response> {
  // 1. CSRF / same-origin hardening (before any auth or DB work).
  if (!isSameOrigin(req)) {
    return json({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }

  // 2. Feature gate: favorites off ⇒ the endpoint does not exist on this instance.
  if (!getStatsToggles().favorites) {
    return json({ ok: false, error: 'Favorites are not enabled on this instance.' }, 404);
  }

  // 3. Require an authenticated session (the session cookie is host-only on APP_ORIGIN).
  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId) {
    return json({ ok: false, error: 'You must be signed in to favorite an item.' }, 401);
  }

  // 4. Parse the JSON body.
  let body: { identifier?: unknown; favorite?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return json({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const identifier = typeof body.identifier === 'string' ? body.identifier.trim() : '';
  if (!identifier) {
    return json({ ok: false, error: 'An item identifier is required.' }, 400);
  }
  if (typeof body.favorite !== 'boolean') {
    return json({ ok: false, error: '`favorite` must be a boolean.' }, 400);
  }

  // 5. Apply the change (idempotent; count kept in step inside one transaction).
  const result = await setFavorite(userId, identifier, body.favorite);
  if (!result) {
    return json({ ok: false, error: 'No such item.' }, 404);
  }
  return json({ ok: true, ...result }, 200);
}
