/**
 * Change an account — `POST /api/admin/users`, SAME-ORIGIN, owners and administrators only.
 * Body: `{ userId, role?, mayImport? }`. The rules (who may change whom) are applied inside
 * `changeAccount`, against the database, never against what the browser claims.
 */
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { ADMIN_ROLES, requireRole } from '../../../lib/roles';
import { changeAccount } from '../../../lib/user-admin';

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
  let body: { userId?: unknown; role?: unknown; mayImport?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  if (typeof body.userId !== 'string' || !body.userId || body.userId.length > 64) {
    return jsonResponse({ ok: false, error: 'Choose an account.' }, 400);
  }
  const change = {
    ...(typeof body.role === 'string' ? { role: body.role.slice(0, 16) } : {}),
    ...(typeof body.mayImport === 'boolean' ? { mayImport: body.mayImport } : {}),
  };
  if (Object.keys(change).length === 0) {
    return jsonResponse({ ok: false, error: 'Nothing to change.' }, 400);
  }
  const result = await changeAccount(principal.userId, body.userId, change);
  if (!result.ok) return jsonResponse({ ok: false, error: result.error }, result.status);
  return jsonResponse({ ok: true, changed: result.changed }, 200);
}
