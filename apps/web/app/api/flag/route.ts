/**
 * Item flag (report) — `POST /api/flag`, SAME-ORIGIN, SERVER-SIDE ONLY.
 *
 * Mirrors `app/api/favorite/route.ts`: an `isSameOrigin` CSRF gate runs FIRST, then a Better-Auth
 * session is required (anonymous ⇒ 401, so flags are attributable and not an anonymous write-spam
 * vector). The flag is stored as a moderation `Takedown` row (status=open) via `recordFlag`.
 *
 * Body: `{ identifier: string, reason: FlagReason }` — `reason` must be one of the fixed
 * archive.org-style categories (any other value ⇒ 400). Response: `{ ok, outcome }`.
 */
import { getSession } from '../../lib/session';
import { isFlagReason, recordFlag } from '../../lib/flag';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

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

/** A browser fetch always carries `Origin`; if present it must name a host this app answers on. */
function isSameOrigin(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return true;
  const originHost = hostOf(origin);
  if (!originHost) return false;
  return allowedHosts(req).has(originHost);
}

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return json({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }

  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId) {
    return json({ ok: false, error: 'You must be signed in to flag an item.' }, 401);
  }

  let body: { identifier?: unknown; reason?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return json({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const identifier = typeof body.identifier === 'string' ? body.identifier.trim() : '';
  if (!identifier) {
    return json({ ok: false, error: 'An item identifier is required.' }, 400);
  }
  if (!isFlagReason(body.reason)) {
    return json({ ok: false, error: 'Unknown flag reason.' }, 400);
  }

  const outcome = await recordFlag({
    userId,
    reporterEmail: session?.user?.email ?? null,
    identifier,
    reason: body.reason,
  });
  if (outcome === 'no-item') {
    return json({ ok: false, error: 'No such item.' }, 404);
  }
  return json({ ok: true, outcome }, 200);
}
