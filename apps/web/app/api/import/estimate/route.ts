/**
 * Import estimate — `POST /api/import/estimate`, SAME-ORIGIN, SERVER-SIDE ONLY, ADMIN-ONLY.
 *
 * Asks the WEB engine what importing a site from web.archive.org would cost (capture count,
 * distinct payloads, advertised size). The engine only lists the remote capture index; no capture
 * is fetched and nothing is written. Admin-only because every call makes this server send a request
 * to web.archive.org.
 *
 * Body: `{ site: string, from?: 'YYYY-MM-DD', to?: 'YYYY-MM-DD' }`.
 */
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { requireImporter } from '../../../lib/roles';
import { toCdxDate } from '../../../lib/import-estimate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const WEB_BASE = process.env.IA_WEB_BASE_URL ?? 'http://127.0.0.1:8081';

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  if (!(await requireImporter())) {
    return jsonResponse({ ok: false, error: 'You do not have permission to import.' }, 403);
  }
  let body: { site?: unknown; from?: unknown; to?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const site = typeof body.site === 'string' ? body.site.trim() : '';
  if (!site || site.length > 300) {
    return jsonResponse({ ok: false, error: 'Enter a site name, e.g. example.com' }, 400);
  }
  const params = new URLSearchParams({ site });
  const from = toCdxDate(body.from);
  const to = toCdxDate(body.to);
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  try {
    const res = await fetch(`${WEB_BASE}/internal/backfill/estimate?${params}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(150_000),
    });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      const error = typeof data.error === 'string' ? data.error : 'Estimate failed.';
      return jsonResponse({ ok: false, error }, res.status === 400 ? 400 : 502);
    }
    return jsonResponse({ ok: true, estimate: data }, 200);
  } catch {
    return jsonResponse({ ok: false, error: 'The web archive is not answering right now. Please try again in a moment.' }, 502);
  }
}
