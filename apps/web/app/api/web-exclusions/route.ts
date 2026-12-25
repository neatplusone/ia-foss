/**
 * Web-archive exclusions — `GET|POST /api/web-exclusions`, SAME-ORIGIN, MODERATORS AND ADMINS ONLY.
 *
 * GET lists every exclusion (active and lifted). POST `{ scope, address, reason }` adds one;
 * POST `{ lift: id }` lifts one. An exclusion hides captures without deleting them, and the signed-in
 * account is recorded on each change. The role check happens here; the WEB engine's `/internal/`
 * routes are not reachable from outside.
 */
import { isSameOrigin, jsonResponse } from '../../lib/same-origin';
import { requireRole, MODERATION_ROLES } from '../../lib/roles';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const WEB_BASE = process.env.IA_WEB_BASE_URL ?? 'http://127.0.0.1:8081';
const DENIED = 'Only moderators and administrators can manage exclusions.';

async function relay(path: string, init?: RequestInit): Promise<Response> {
  try {
    const res = await fetch(`${WEB_BASE}${path}`, {
      ...init,
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      const error = typeof data.error === 'string' ? data.error : 'That could not be done.';
      return jsonResponse({ ok: false, error }, [400, 404, 409].includes(res.status) ? res.status : 502);
    }
    return jsonResponse({ ok: true, ...data }, 200);
  } catch {
    return jsonResponse({ ok: false, error: 'The web archive is not answering right now.' }, 502);
  }
}

export async function GET(req: Request): Promise<Response> {
  if (!(await requireRole(MODERATION_ROLES))) return jsonResponse({ ok: false, error: DENIED }, 403);
  // `?sites=1[&q=…][&offset=…]` — the sites this archive holds, for the same staff.
  const params = new URL(req.url).searchParams;
  if (params.get('sites')) {
    const q = new URLSearchParams({
      q: (params.get('q') ?? '').slice(0, 100),
      limit: '50',
      offset: String(Math.max(0, Number.parseInt(params.get('offset') ?? '0', 10) || 0)),
    });
    return relay(`/internal/sites?${q}`);
  }
  return relay('/internal/exclusions');
}

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const principal = await requireRole(MODERATION_ROLES);
  if (!principal) return jsonResponse({ ok: false, error: DENIED }, 403);
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const actor = principal.email ?? principal.userId;
  const post = (path: string, payload: unknown) =>
    relay(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  const lift = text(body.lift, 64);
  if (lift) {
    if (!/^[0-9A-Za-z]+$/.test(lift)) return jsonResponse({ ok: false, error: 'No such exclusion.' }, 404);
    return post(`/internal/exclusions/${lift}/lift`, { actor, reason: text(body.reason, 2001) });
  }
  return post('/internal/exclusions', {
    scope: text(body.scope, 16),
    address: text(body.address, 2001),
    reason: text(body.reason, 2001),
    public_note: text(body.publicNote, 301),
    effect: text(body.effect, 16),
    actor,
  });
}
