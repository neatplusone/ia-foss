/**
 * Make an account — `POST /api/admin/users/create`, SAME-ORIGIN, owners and administrators only.
 * Body: `{ email, name?, role?: 'uploader' | 'moderator' }`. Answers `{ ok, email, password }`:
 * the password is made here and returned this once; it is not stored readable anywhere.
 */
import { isSameOrigin, jsonResponse } from '../../../../lib/same-origin';
import { ADMIN_ROLES, requireRole } from '../../../../lib/roles';
import { checkNewAccount, createAccountByAdmin } from '../../../../lib/account-create';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const principal = await requireRole(ADMIN_ROLES);
  if (!principal) {
    return jsonResponse({ ok: false, error: 'Only administrators and owners can make accounts.' }, 403);
  }
  let body: Record<string, unknown>;
  try {
    const parsed = (await req.json()) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const input = checkNewAccount(body);
  if (typeof input === 'string') return jsonResponse({ ok: false, error: input }, 400);
  const result = await createAccountByAdmin(principal.userId, input);
  if (!result.ok) return jsonResponse({ ok: false, error: result.error }, result.status);
  const res = jsonResponse({ ok: true, email: result.email, password: result.password }, 200);
  res.headers.set('cache-control', 'no-store');
  return res;
}
