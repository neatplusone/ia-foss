/** Forget website imports that have ended — `POST /api/import/jobs/clear`, SAME-ORIGIN, importers
 *  only. Staff clear everyone's; anyone else the ones they started. What was imported stays. */
import { isSameOrigin, jsonResponse } from '../../../../lib/same-origin';
import { requireImporter } from '../../../../lib/roles';
import { engineBackfill } from '../../../../lib/import-engine';
import { ownImportIds, seesAllImports } from '../../../../lib/import-owner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const principal = await requireImporter();
  if (!principal) {
    return jsonResponse({ ok: false, error: 'You do not have permission to import.' }, 403);
  }
  const body = seesAllImports(principal) ? {} : { ids: [...(await ownImportIds(principal.userId))].slice(0, 1000) };
  return engineBackfill('jobs/clear', { method: 'POST', body });
}
