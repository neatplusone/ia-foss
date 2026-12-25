/**
 * Import everything an archive.org account uploaded — `GET|POST /api/import/accounts`,
 * SAME-ORIGIN, importers only (owners, administrators, and accounts given the import permission),
 * exactly as `/api/import/items`.
 *
 * GET lists account imports (your own; staff see everyone's). POST `{ action: 'check', account }`
 * says what an import would bring without copying anything; POST `{ action: 'start', account,
 * originalsOnly?, visibility? }` queues it (or, for an account imported before, looks for new
 * uploads). `account` is `@name` or the profile link.
 */
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { requireImporter } from '../../../lib/roles';
import { itemImportCall } from '../../../lib/item-import';
import { accountHandleFrom } from '../../../import/account-handle';
import { getPrisma } from '@ia-foss/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DENIED = 'You do not have permission to import.';

export async function GET(): Promise<Response> {
  const principal = await requireImporter();
  if (!principal) return jsonResponse({ ok: false, error: DENIED }, 403);
  return itemImportCall(principal, 'accounts');
}

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const principal = await requireImporter();
  if (!principal) return jsonResponse({ ok: false, error: DENIED }, 403);
  let body: { action?: unknown; account?: unknown; originalsOnly?: unknown; visibility?: unknown; collection?: unknown; collections?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  // Only the name goes on from here: nothing typed can choose where the request is sent.
  const name = accountHandleFrom(body.account);
  if (!name) {
    return jsonResponse(
      { ok: false, error: 'Enter an archive.org account: its page link (archive.org/details/@name) or @name.' },
      400,
    );
  }
  const handle = `@${name}`;
  if (body.action === 'check') {
    // the list of a large account takes a while to arrive
    return itemImportCall(principal, 'accounts/plan', { method: 'POST', body: { handle }, timeoutMs: 120_000 });
  }
  if (body.action === 'start') {
    const originalsOnly = body.originalsOnly === true;
    const visibility = typeof body.visibility === 'string' ? body.visibility.slice(0, 16) : '';
    // Checked by the items service: administrators only, and it must be a collection here.
    const collections = (Array.isArray(body.collections) ? body.collections : [body.collection])
      .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
      .map((v) => v.trim().slice(0, 100))
      .slice(0, 20);
    const started = await itemImportCall(principal, 'accounts', {
      method: 'POST',
      body: { handle, originalsOnly, ...(visibility ? { visibility } : {}), ...(collections.length ? { collections } : {}) },
    });
    if (started.ok) {
      // On the record: who brought which account's uploads in. Never fails the import itself.
      await getPrisma()
        .auditLog.create({
          data: { actor: principal.userId, action: 'account.import', target: handle, detail: { originalsOnly, ...(collections.length ? { collections } : {}) } },
        })
        .catch(() => undefined);
    }
    return started;
  }
  return jsonResponse({ ok: false, error: 'Unknown action.' }, 400);
}
