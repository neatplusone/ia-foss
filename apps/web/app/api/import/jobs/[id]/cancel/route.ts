/** Cancel an import — `POST /api/import/jobs/{id}/cancel`, SAME-ORIGIN, ADMIN-ONLY. */
import { isSameOrigin, jsonResponse } from '../../../../../lib/same-origin';
import { requireImporter } from '../../../../../lib/roles';
import { engineBackfill } from '../../../../../lib/import-engine';
import { seesAllImports, startedBy } from '../../../../../lib/import-owner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const principal = await requireImporter();
  if (!principal) {
    return jsonResponse({ ok: false, error: 'You do not have permission to import.' }, 403);
  }
  const { id } = await ctx.params;
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) {
    return jsonResponse({ ok: false, error: 'No such import.' }, 404);
  }
  // Staff may stop any import; anyone else only one they started (same answer as "not there").
  if (!seesAllImports(principal) && !(await startedBy(principal.userId, id))) {
    return jsonResponse({ ok: false, error: 'No such import.' }, 404);
  }
  return engineBackfill(`jobs/${id}/cancel`, { method: 'POST', body: {} });
}
