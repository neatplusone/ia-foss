/**
 * File an item as another kind — `POST /api/items/mediatype`, SAME-ORIGIN, SERVER-SIDE ONLY.
 *
 * The Manage page's "Media type" choice. Same gate order as the other write routes: the same-origin
 * check first, then a signed-in session. Who may change which item is decided by `setItemMediatype`,
 * which reads the caller's role from the database.
 *
 * Body: `{ identifier: string, mediatype: 'texts' | 'movies' | 'audio' | 'image' | 'software' | 'data' }`.
 * Response: `{ ok, from, to, changed }`, or `{ ok: false, error }` with the refusal's status.
 */
import { getSession } from '../../../lib/session';
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { CHOOSABLE_MEDIATYPES, setItemMediatype, type ChoosableMediatype } from '../../../lib/owner-items';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId) {
    return jsonResponse({ ok: false, error: 'You must be signed in.' }, 401);
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const { identifier, mediatype } = (body ?? {}) as { identifier?: unknown; mediatype?: unknown };
  if (typeof identifier !== 'string' || identifier.trim() === '' || identifier.length > 200) {
    return jsonResponse({ ok: false, error: 'identifier must be an item identifier.' }, 400);
  }
  if (typeof mediatype !== 'string' || !(CHOOSABLE_MEDIATYPES as readonly string[]).includes(mediatype)) {
    return jsonResponse({ ok: false, error: 'Choose texts, video, audio, images, software or data.' }, 400);
  }
  const result = await setItemMediatype(userId, identifier.trim(), mediatype as ChoosableMediatype);
  if (!result.ok) return jsonResponse({ ok: false, error: result.error }, result.status);
  return jsonResponse(result, 200);
}
