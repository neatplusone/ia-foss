/**
 * Import archive.org items — `GET|POST /api/import/items`, SAME-ORIGIN, importers only (owners,
 * administrators, and accounts given the import permission).
 *
 * GET lists imports (your own; staff see everyone's). POST `{ action: 'check', item }` shows what
 * an import would bring without copying anything; POST `{ action: 'start', item, originalsOnly?,
 * visibility? }` queues it.
 */
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { requireImporter } from '../../../lib/roles';
import { itemImportCall, itemNameFrom } from '../../../lib/item-import';
import { getPrisma } from '@ia-foss/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DENIED = 'You do not have permission to import.';

export async function GET(): Promise<Response> {
  const principal = await requireImporter();
  if (!principal) return jsonResponse({ ok: false, error: DENIED }, 403);
  return itemImportCall(principal, 'jobs');
}

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const principal = await requireImporter();
  if (!principal) return jsonResponse({ ok: false, error: DENIED }, 403);
  let body: { action?: unknown; item?: unknown; originalsOnly?: unknown; visibility?: unknown; collection?: unknown; collections?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const identifier = typeof body.item === 'string' ? itemNameFrom(body.item) : null;
  if (!identifier) {
    return jsonResponse(
      { ok: false, error: 'Enter the name of an archive.org item, or its link (archive.org/details/…).' },
      400,
    );
  }
  const originalsOnly = body.originalsOnly === true;
  if (body.action === 'check') {
    return itemImportCall(principal, 'plan', { method: 'POST', body: { identifier, originalsOnly }, timeoutMs: 60_000 });
  }
  if (body.action === 'start') {
    const visibility = typeof body.visibility === 'string' ? body.visibility.slice(0, 16) : '';
    // Checked by the items service: administrators only, and it must be a collection here.
    const collections = (Array.isArray(body.collections) ? body.collections : [body.collection])
      .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
      .map((v) => v.trim().slice(0, 100))
      .slice(0, 20);
    const started = await itemImportCall(principal, 'jobs', {
      method: 'POST',
      body: { identifier, originalsOnly, ...(visibility ? { visibility } : {}), ...(collections.length ? { collections } : {}) },
    });
    if (started.ok) {
      // On the record: who brought which item in. Never fails the import that has just started.
      await getPrisma()
        .auditLog.create({
          data: { actor: principal.userId, action: 'item.import', target: identifier, detail: { originalsOnly, ...(collections.length ? { collections } : {}) } },
        })
        .catch(() => undefined);
    }
    return started;
  }
  return jsonResponse({ ok: false, error: 'Unknown action.' }, 400);
}
