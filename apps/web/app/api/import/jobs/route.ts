/**
 * Import jobs — `GET|POST /api/import/jobs`, SAME-ORIGIN, SERVER-SIDE ONLY, ADMIN-ONLY.
 *
 * GET lists recent imports with progress. POST `{ site, from?, to?, anyway? }` queues an import of a site
 * from web.archive.org; the WEB engine runs one at a time. `anyway: true` goes past the archive's
 * per-import capture limit, once the person was told the import is over it. Admin-only because it makes this server
 * download from web.archive.org and adds public captures to the archive.
 */
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { requireImporter } from '../../../lib/roles';
import { toCdxDate } from '../../../lib/import-estimate';
import { engineBackfill } from '../../../lib/import-engine';
import { onlyOwn, ownImportIds, recordImportStart, seesAllImports } from '../../../lib/import-owner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  const principal = await requireImporter();
  if (!principal) {
    return jsonResponse({ ok: false, error: 'You do not have permission to import.' }, 403);
  }
  const all = seesAllImports(principal);
  // Looking further back for one person's imports, so theirs are not pushed out by others'.
  const res = await engineBackfill(all ? 'jobs' : 'jobs?limit=500');
  if (!res.ok || all) return res;
  // Someone who was only given the import permission sees the imports they started.
  const data = (await res.json()) as { jobs?: { id?: unknown }[] };
  const own = await ownImportIds(principal.userId);
  return jsonResponse({ ...data, jobs: onlyOwn(Array.isArray(data.jobs) ? data.jobs : [], own).slice(0, 25) }, 200);
}

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const principal = await requireImporter();
  if (!principal) {
    return jsonResponse({ ok: false, error: 'You do not have permission to import.' }, 403);
  }
  let body: { site?: unknown; from?: unknown; to?: unknown; anyway?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const site = typeof body.site === 'string' ? body.site.trim() : '';
  if (!site || site.length > 300) {
    return jsonResponse({ ok: false, error: 'Enter a site name, e.g. example.com' }, 400);
  }
  const res = await engineBackfill('jobs', {
    method: 'POST',
    body: { site, from: toCdxDate(body.from), to: toCdxDate(body.to), anyway: body.anyway === true },
  });
  if (!res.ok) return res;
  const data = (await res.json()) as { job?: { id?: unknown } };
  if (typeof data.job?.id === 'string') {
    try {
      // On the record, and what lets this person see and stop the import later.
      await recordImportStart(principal, data.job.id, site);
    } catch {
      // Without the record nobody but staff could stop it: stop it now and say so.
      await engineBackfill(`jobs/${data.job.id}/cancel`, { method: 'POST', body: {} });
      return jsonResponse({ ok: false, error: 'The import could not be started. Please try again.' }, 502);
    }
  }
  return jsonResponse(data, 200);
}
