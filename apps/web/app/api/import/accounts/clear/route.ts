/** Forget accounts imports that have ended — `POST /api/import/accounts/clear`, SAME-ORIGIN, importers
 *  only. Staff clear everyone's; anyone else their own. The imported items stay. */
import { isSameOrigin, jsonResponse } from '../../../../lib/same-origin';
import { requireImporter } from '../../../../lib/roles';
import { itemImportCall } from '../../../../lib/item-import';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const principal = await requireImporter();
  if (!principal) return jsonResponse({ ok: false, error: 'You do not have permission to import.' }, 403);
  return itemImportCall(principal, 'accounts/clear', { method: 'POST', body: {} });
}
