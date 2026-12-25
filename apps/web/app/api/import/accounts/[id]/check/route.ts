/** Look for new uploads of an account imported before — `POST /api/import/accounts/{id}/check`. Your own; staff may check anyone's. Items already here are not fetched again. */
import { isSameOrigin, jsonResponse } from '../../../../../lib/same-origin';
import { requireImporter } from '../../../../../lib/roles';
import { itemImportCall } from '../../../../../lib/item-import';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const principal = await requireImporter();
  if (!principal) return jsonResponse({ ok: false, error: 'You do not have permission to import.' }, 403);
  const { id } = await ctx.params;
  if (!/^[a-z0-9]{10,40}$/.test(id)) return jsonResponse({ ok: false, error: 'No such import.' }, 404);
  return itemImportCall(principal, `accounts/${id}/check`, { method: 'POST', body: {} });
}
