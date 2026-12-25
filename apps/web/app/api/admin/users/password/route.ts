/**
 * Make a new password for an account: `POST /api/admin/users/password`, SAME-ORIGIN, owners and
 * administrators only. Body: `{ userId }` and nothing else: no password can be passed in. Answers
 * `{ ok, email, password }`; the password is made on the server and returned this once. The rules
 * (who may change whom, never one's own) are applied inside `newPasswordByAdmin`, against the
 * database.
 */
import { isSameOrigin, jsonResponse } from '../../../../lib/same-origin';
import { ADMIN_ROLES, requireRole } from '../../../../lib/roles';
import { newPasswordByAdmin } from '../../../../lib/user-admin';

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
  const result = await newPasswordByAdmin(principal.userId, body.userId);
  if (!result.ok) return jsonResponse({ ok: false, error: result.error }, result.status);
  const res = jsonResponse({ ok: true, email: result.email, password: result.password }, 200);
  res.headers.set('cache-control', 'no-store');
  return res;
}
