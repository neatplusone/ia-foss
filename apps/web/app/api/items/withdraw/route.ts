/**
 * Withdraw own items — `POST /api/items/withdraw`, SAME-ORIGIN, SERVER-SIDE ONLY.
 *
 * The owner's "Remove items" action on their own profile. Same gate order as the other write
 * routes: `isSameOrigin` CSRF check FIRST, then a required Better-Auth session (anonymous ⇒ 401).
 * `withdrawItems` only flips items the caller OWNS from public → private, so a signed-in user can
 * never withdraw someone else's item or hard-delete anything — it is a reversible darken.
 *
 * Body: `{ identifiers: string[] }`. Response: `{ ok, withdrawn }` (count actually changed).
 */
import { getSession } from '../../../lib/session';
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { withdrawItems, staffSetVisibility } from '../../../lib/owner-items';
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

  if (!isVisibilityAllowed('private')) {
    return jsonResponse({ ok: false, error: 'This archive does not allow private items.' }, 403);
  }
  // The caller's own items, then — for the people who run the archive — anyone else's. The second
  // call checks the caller's role itself and does nothing for an ordinary member.
  const withdrawn =
    (await withdrawItems(userId, identifiers as string[])) +
    (await staffSetVisibility(userId, identifiers as string[], 'private'));
  return jsonResponse({ ok: true, withdrawn }, 200);
}
