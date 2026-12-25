/**
 * Set one item's visibility — `POST /api/items/visibility`, SAME-ORIGIN, SERVER-SIDE ONLY.
 *
 * The Manage page's public / unlisted / private choice. Same gate order as the other write routes:
 * the same-origin check first, then a signed-in session. Who may make which change is decided by
 * `setItemVisibility`, which reads the caller's role from the database.
 *
 * Body: `{ identifier: string, visibility: 'public' | 'unlisted' | 'private' }`.
 * Response: `{ ok, from, to, changed }`, or `{ ok: false, error }` with the refusal's status.
 */
import { isVisibilityAllowed } from '@ia-foss/core';
import { getSession } from '../../../lib/session';
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { setItemVisibility, type ItemVisibility } from '../../../lib/owner-items';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const CHOICES: readonly string[] = ['public', 'unlisted', 'private'];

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
  const { identifier, visibility } = (body ?? {}) as { identifier?: unknown; visibility?: unknown };
  if (typeof identifier !== 'string' || identifier.trim() === '' || identifier.length > 200) {
    return jsonResponse({ ok: false, error: 'identifier must be an item identifier.' }, 400);
  }
  if (typeof visibility !== 'string' || !CHOICES.includes(visibility)) {
    return jsonResponse({ ok: false, error: 'visibility must be public, unlisted or private.' }, 400);
  }
  if (!isVisibilityAllowed(visibility)) {
    return jsonResponse({ ok: false, error: `This archive does not allow ${visibility} items.` }, 403);
  }

  const result = await setItemVisibility(userId, identifier.trim(), visibility as ItemVisibility);
  if (!result.ok) return jsonResponse({ ok: false, error: result.error }, result.status);
  return jsonResponse(result, 200);
}
