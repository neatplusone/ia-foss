/**
 * Confirm an account — `POST /api/admin/users/confirm`, SAME-ORIGIN, owners and administrators
 * only. Body: `{ userId }` and nothing else: no address can be passed in, so this can never
 * change the address an account signs in with. For archives that cannot send the confirmation
 * link. The rules (who may change whom) are applied inside `confirmAccount`, against the
 * database, never against what the browser claims.
 */
import { isSameOrigin, jsonResponse } from '../../../../lib/same-origin';
import { ADMIN_ROLES, requireRole } from '../../../../lib/roles';
import { confirmAccount } from '../../../../lib/user-admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const principal = await requireRole(ADMIN_ROLES);
  if (!principal) {
    return jsonResponse({ ok: false, error: 'Only administrators and owners can manage accounts.' }, 403);
  }
  let body: { userId?: unknown };
  try {
    const parsed = (await req.json()) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
    body = parsed as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  if (typeof body.userId !== 'string' || !body.userId || body.userId.length > 64) {
    return jsonResponse({ ok: false, error: 'Choose an account.' }, 400);
  }
  const result = await confirmAccount(principal.userId, body.userId);
  if (!result.ok) return jsonResponse({ ok: false, error: result.error }, result.status);
  return jsonResponse({ ok: true, changed: result.changed }, 200);
}
