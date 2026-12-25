/** What the bar above an archived page shows for one capture — `GET /api/web/replay-info?ts=&url=`.
 *  Asked by the bar when the visitor follows a link inside the archived page, so the capture
 *  count, the timeline and "About this capture" follow along. It answers exactly what the page
 *  `/web/<ts>/<url>` would show, to the same people. */
import { jsonResponse } from '../../../lib/same-origin';
import { fetchCapturesOf, replayShellData } from '../../../lib/replay-shell';
import { nearestCapture } from '../../../lib/wayback';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const ts = q.get('ts') ?? '';
  const address = (q.get('url') ?? '').replace(/^https?:\/+/i, '');
  if (!/^\d{14}$/.test(ts) || !address || address.length > 2000) {
    return jsonResponse({ ok: false, error: 'Not found.' }, 404);
  }
  const found = await fetchCapturesOf(address);
  const match = found.error ? null : nearestCapture(ts, found.rows);
  if (!match) return jsonResponse({ ok: false, error: 'Not found.' }, 404);
  return jsonResponse({ ok: true, shell: replayShellData(address, match, found.rows) }, 200);
}
