/**
 * `GET /api/save/screenshot?url=…&ts=…` — the picture a browser took of a page when it was saved.
 *
 * Open to anyone who could open the capture itself: the engine answers only while the capture is
 * shown (not excluded since), with the same rules as replay. The bytes are a PNG the engine has
 * checked to be a plain picture; they are still served as a picture and nothing else: no script
 * can run from this address.
 */
import { SAVE_ENGINE_BASE } from '../../../lib/save-jobs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BYTES = 8 * 1024 * 1024;

export async function GET(req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const url = q.get('url') ?? '';
  const ts = q.get('ts') ?? '';
  const notFound = new Response('Not found.', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  if (!/^\d{14}$/.test(ts) || !/^https?:\/\//i.test(url) || url.length > 2000) return notFound;
  try {
    const res = await fetch(
      `${SAVE_ENGINE_BASE}/internal/screenshot?url=${encodeURIComponent(url)}&ts=${ts}`,
      { cache: 'no-store', signal: AbortSignal.timeout(20_000) },
    );
    if (!res.ok || res.headers.get('content-type') !== 'image/png') return notFound;
    const png = Buffer.from(await res.arrayBuffer());
    if (png.length > MAX_BYTES || png.subarray(0, 8).toString('latin1') !== '\x89PNG\r\n\x1a\n') return notFound;
    return new Response(png, {
      status: 200,
      headers: {
        'content-type': 'image/png',
        'content-length': String(png.length),
        'content-disposition': `inline; filename="screenshot-${ts}.png"`,
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'cross-origin-resource-policy': 'same-origin',
        // Short: an address excluded later stops being shown here within minutes.
        'cache-control': 'private, max-age=300',
      },
    });
  } catch {
    return notFound;
  }
}
