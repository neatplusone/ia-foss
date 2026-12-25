/**
 * Re-publish own items — `POST /api/items/publish`, SAME-ORIGIN, SERVER-SIDE ONLY.
 *
 * The owner's "Publish items" action on their own profile — the inverse of `/api/items/withdraw`.
 * Same gate order as the other write routes: `isSameOrigin` CSRF check FIRST, then a required
 * Better-Auth session (anonymous ⇒ 401). `publishItems` only flips items the caller OWNS from
 * private → public, and never touches a moderator-darkened item, so a signed-in user can only
 * restore their OWN withdrawn uploads — never publish someone else's item or override moderation.
 *
 * Body: `{ identifiers: string[] }`. Response: `{ ok, published }` (count actually changed).
 */
import { getSession } from '../../../lib/session';
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { publishItems, staffSetVisibility } from '../../../lib/owner-items';
import { isVisibilityAllowed } from '@ia-foss/core';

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
  const identifiers = (body as { identifiers?: unknown } | null)?.identifiers;
  if (!Array.isArray(identifiers) || identifiers.some((v) => typeof v !== 'string')) {
    return jsonResponse({ ok: false, error: 'identifiers must be an array of strings.' }, 400);
  }

  if (!isVisibilityAllowed('public')) {
    return jsonResponse({ ok: false, error: 'This archive does not allow public items.' }, 403);
  }
  // The caller's own items, then — for the people who run the archive — anyone else's. The second
  // call checks the caller's role itself and does nothing for an ordinary member.
  const published =
    (await publishItems(userId, identifiers as string[])) +
    (await staffSetVisibility(userId, identifiers as string[], 'public'));
  return jsonResponse({ ok: true, published }, 200);
}
