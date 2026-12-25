/**
 * `GET /api/save/{id}/wacz` — download the captures of one save as a WACZ file.
 *
 * For the person who made the save, and nobody else: the account that made it must be signed in
 * (a link from the results email leads to sign-in first, as does any such link opened by
 * someone who is not signed in); a visitor without an account needs the
 * link token from their result page (`?t=`, good for a day). The file can be had for a limited
 * number of days after the save finished; the engine builds it on request, from what a visitor
 * could open in the archive at that moment, and refuses when that time is over.
 *
 * Always a download (never shown in the page), never cached, and the address is not passed on to
 * other sites.
 */
import { visitorKey } from '../../../../lib/save-limit';
import { currentVisitor } from '../../../../lib/items-fetch';
import { getSession } from '../../../../lib/session';
import { JOB_ID, SAVE_ENGINE_BASE, engineJob, mayOpen } from '../../../../lib/save-jobs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Each download makes the engine read and package files: a few per person in ten minutes. */
const PER_WINDOW = 6;
const WINDOW_MS = 10 * 60_000;
const recent = new Map<string, number[]>();

function overPace(who: string, now = Date.now()): boolean {
  const times = (recent.get(who) ?? []).filter((t) => now - t < WINDOW_MS);
  const over = times.length >= PER_WINDOW;
  if (!over) times.push(now);
  recent.set(who, times);
  if (recent.size > 5000) for (const [k, v] of recent) if (!v.some((t) => now - t < WINDOW_MS)) recent.delete(k);
  return over;
}

const HEADERS = {
  'cache-control': 'private, no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

function plain(message: string, status: number): Response {
  return new Response(message, { status, headers: { ...HEADERS, 'content-type': 'text/plain; charset=utf-8' } });
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  const session = await getSession().catch(() => null);
  const userId = session?.user?.id ?? null;
  const job = await engineJob(id);
  const token = new URL(req.url).searchParams.get('t');
  if (!job || !mayOpen(job, { userId }, 'save-wacz', token)) {
    // Nobody is signed in: this may be the link from a results email. Sign in, then back. The
    // same answer whether or not there is such a save, so the link says nothing to a stranger.
    if (userId === null && JOB_ID.test(id)) {
      return new Response(null, {
        status: 303,
        headers: { ...HEADERS, location: `/login?next=${encodeURIComponent(`/api/save/${id}/wacz`)}` },
      });
    }
    return plain('This download was not found.', 404);
  }
  if (!job.wacz_until) {
    return plain(
      job.status === 'done'
        ? 'This download is no longer available.'
        : 'This save has not finished, or nothing was saved.',
      job.status === 'done' ? 410 : 409,
    );
  }
  if (overPace(userId ?? visitorKey(await currentVisitor()))) {
    return plain('You have downloaded several of these in the last few minutes. Try again shortly.', 429);
  }
  let res: Response;
  try {
    res = await fetch(`${SAVE_ENGINE_BASE}/internal/save/jobs/${job.id}/wacz`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(10 * 60_000),
    });
  } catch {
    return plain('The web archive is not answering right now. Please try again in a moment.', 502);
  }
  if (!res.ok || !res.body) {
    let message = 'The download could not be prepared.';
    try {
      const data = (await res.json()) as { error?: unknown };
      if (typeof data.error === 'string') message = data.error;
    } catch {
      /* keep the plain message */
    }
    return plain(message, [404, 409, 410, 413, 429, 503, 507].includes(res.status) ? res.status : 502);
  }
  const stamp = job.pages.find((p) => p.timestamp)?.timestamp ?? job.id;
  const length = res.headers.get('content-length');
  return new Response(res.body, {
    status: 200,
    headers: {
      ...HEADERS,
      'content-type': 'application/wacz',
      'content-disposition': `attachment; filename="saved-pages-${stamp}.wacz"`,
      ...(length ? { 'content-length': length } : {}),
    },
  });
}
