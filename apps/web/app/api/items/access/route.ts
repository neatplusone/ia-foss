/**
 * Require sign-in to download — `POST /api/items/access`, SAME-ORIGIN, owner only.
 *
 * Body `{ identifier, restricted: boolean }`. Sets or clears the item's `access-restricted-item`
 * flag (archive.org's login-required items): the item stays listed and its page loads, but file
 * bytes are refused to anyone who is not signed in — enforced by the ITEMS engine, not this route.
 */
import { getSession } from '../../../lib/session';
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { IDENTIFIER_RE, writeAccessKey } from '../../../lib/owner-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId) return jsonResponse({ ok: false, error: 'You must be signed in.' }, 401);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const { identifier, restricted } = (body ?? {}) as { identifier?: unknown; restricted?: unknown };
  if (typeof identifier !== 'string' || !IDENTIFIER_RE.test(identifier)) {
    return jsonResponse({ ok: false, error: 'A valid item identifier is required.' }, 400);
  }
  if (typeof restricted !== 'boolean') {
    return jsonResponse({ ok: false, error: '"restricted" must be true or false.' }, 400);
  }
  const result = await writeAccessKey(userId, identifier, 'access-restricted-item', () =>
    restricted ? ['true'] : [],
  );
  return jsonResponse(result.body, result.status);
}
