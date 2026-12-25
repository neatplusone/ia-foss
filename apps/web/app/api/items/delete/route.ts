/**
 * Delete items for good — `POST /api/items/delete`, SAME-ORIGIN, signed in.
 * Body: `{ identifiers: [...] }`. Answers `{ ok, deleted, size }`, or
 * `{ ok: false, error, refused: [{ identifier, reason }] }`: all or nothing, so on a refusal
 * nothing was deleted.
 *
 * The session only says WHO is asking. Whether they may — their own uploads, or anyone's for owners
 * and administrators — is decided by the items service, from the database, in the same transaction
 * that deletes and writes the record of it (apps/api repo/itemDelete.ts).
 */
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { getSession } from '../../../lib/session';
import { checkSelection, deleteItems } from '../../../lib/admin-items';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const userId = (await getSession())?.user?.id;
  if (!userId) return jsonResponse({ ok: false, error: 'You must be signed in.' }, 401);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const raw = (body as { identifiers?: unknown } | null)?.identifiers;
  const chosen = checkSelection(Array.isArray(raw) ? raw : []);
  if (typeof chosen === 'string') return jsonResponse({ ok: false, error: chosen }, 400);

  const result = await deleteItems(userId, chosen);
  return jsonResponse(result.body, result.status);
}
