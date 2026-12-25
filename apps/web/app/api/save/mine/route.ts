/**
 * The signed-in person's own list of pages they saved ("My web archive"): `GET` reads more of it,
 * `DELETE /api/save/mine` `{ id }` takes one page off the signed-in person's own list of saved
 * pages ("My web archive"). The capture itself stays in the archive; only the list entry goes.
 * The account is the one that is signed in: nothing in the request can name another.
 */
import { getSession } from '../../../lib/session';
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { JOB_ID, SAVE_ENGINE_BASE, savedPages } from '../../../lib/save-jobs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** `GET /api/save/mine?before=…` — the next page of the signed-in person's own list. */
export async function GET(req: Request): Promise<Response> {
  const session = await getSession().catch(() => null);
  const userId = session?.user?.id;
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store' };
  if (!userId) return new Response(JSON.stringify({ ok: false, error: 'Sign in to see your list.' }), { status: 401, headers });
  const list = await savedPages(userId, new URL(req.url).searchParams.get('before'));
  if (!list) {
    return new Response(
      JSON.stringify({ ok: false, error: 'The web archive is not answering right now. Please try again in a moment.' }),
      { status: 502, headers },
    );
  }
  return new Response(JSON.stringify({ ok: true, ...list }), { headers });
}

export async function DELETE(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  const session = await getSession().catch(() => null);
  const userId = session?.user?.id;
  if (!userId) return jsonResponse({ ok: false, error: 'Sign in to change your list.' }, 401);
  let id = '';
  try {
    const body = (await req.json()) as { id?: unknown };
    id = typeof body.id === 'string' ? body.id : '';
  } catch {
    /* handled below */
  }
  if (!JOB_ID.test(id)) return jsonResponse({ ok: false, error: 'That entry was not found.' }, 404);
  try {
    const res = await fetch(
      `${SAVE_ENGINE_BASE}/internal/save/mine/${id}?actor=${encodeURIComponent(userId)}`,
      { method: 'DELETE', cache: 'no-store', signal: AbortSignal.timeout(10_000) },
    );
    if (res.status === 404) return jsonResponse({ ok: false, error: 'That entry was not found.' }, 404);
    if (!res.ok) throw new Error('engine');
    return jsonResponse({ ok: true }, 200);
  } catch {
    return jsonResponse({ ok: false, error: 'The web archive is not answering right now. Please try again in a moment.' }, 502);
  }
}
