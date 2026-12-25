/**
 * Put items into a collection, or take them out — `POST /api/admin/items/collection`,
 * SAME-ORIGIN, owners and administrators only. Body: `{ collection, action: 'add' | 'remove',
 * identifiers: [...] }`. Who uploaded the items does not change.
 * Answers `{ ok, changed, unchanged, refused: [{ identifier, reason }], title }`: each item is
 * done on its own, so some can be refused while the others are changed.
 */
import { isSameOrigin, jsonResponse } from '../../../../lib/same-origin';
import { ADMIN_ROLES, requireRole } from '../../../../lib/roles';
import { changeItemsCollection, checkSelection } from '../../../../lib/admin-items';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const principal = await requireRole(ADMIN_ROLES);
  if (!principal) {
    return jsonResponse({ ok: false, error: 'Only administrators and owners can do this here.' }, 403);
  }
  let body: Record<string, unknown>;
  try {
    const parsed = (await req.json()) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const collection = checkSelection([body.collection]);
  if (typeof collection === 'string') return jsonResponse({ ok: false, error: 'Choose a collection.' }, 400);
  const action = body.action === 'remove' ? 'remove' : body.action === 'add' ? 'add' : null;
  if (!action) return jsonResponse({ ok: false, error: 'Choose whether to add or take out.' }, 400);
  const chosen = checkSelection(body.identifiers);
  if (typeof chosen === 'string') return jsonResponse({ ok: false, error: chosen }, 400);
  const result = await changeItemsCollection(principal.userId, collection[0]!, action, chosen);
  return jsonResponse(result.body, result.status);
}
