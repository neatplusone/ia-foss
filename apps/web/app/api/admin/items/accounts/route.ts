/**
 * Accounts to choose from on Administration → Items — `GET /api/admin/items/accounts?q=…`,
 * owners and administrators only. Answers `{ ok, accounts: [{ id, name, email, handle, canReceive }] }`
 * (at most 20; type more to narrow).
 */
import { jsonResponse } from '../../../../lib/same-origin';
import { ADMIN_ROLES, requireRole } from '../../../../lib/roles';
import { findAccounts } from '../../../../lib/admin-items';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  const principal = await requireRole(ADMIN_ROLES);
  if (!principal) return jsonResponse({ ok: false, error: 'This is for the people who run this archive.' }, 403);
  const q = new URL(req.url).searchParams.get('q') ?? '';
  const res = jsonResponse({ ok: true, accounts: await findAccounts(q) }, 200);
  res.headers.set('cache-control', 'no-store');
  return res;
}
