/**
 * Edit own item metadata — `POST /api/items/metadata`, SAME-ORIGIN, SERVER-SIDE ONLY.
 *
 * The save action of the owner's metadata editor. Gate order matches the other write routes:
 * `isSameOrigin` CSRF check FIRST, then a required Better-Auth session (anonymous ⇒ 401).
 *
 * This route does NOT write metadata itself. It diffs the submitted fields against the item's current
 * metadata into an ias3 JSON-Patch and sends it to the ITEMS engine's `POST /metadata/{id}` with the
 * CALLER'S OWN keypair — the same wire operation as `ia metadata --modify`. The engine therefore
 * remains the authority for persistence: it verifies the keypair, re-authorizes the write, enforces
 * the moderation write-freeze (451) and persists. Before that, this route requires the session user
 * to be the item's recorded creator (the engine applies the same rule again; an item with no owner
 * is staff-only there). Only ever the session user's own credential is presented.
 *
 * Body: `{ identifier: string, metadata: { [key]: string[] } }` — only the fields the editor shows;
 * an empty list removes that key. Response: `{ ok, changed }` (number of fields actually changed).
 */
import { itemsFetch } from '../../../lib/items-fetch';
import { getSession } from '../../../lib/session';
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { recoverActiveSecret } from '../../../lib/keypair';
import { lowAuthHeader } from '../../../lib/ias3-upload';
import { fetchItem } from '../../../lib/api';
import { buildPatch, cleanHtmlValues, normalizeSubmission, toValues } from '../../../lib/item-edit';
import { getEditableItem, recordMetadataEdit, withRecord } from '../../../lib/owner-manage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const IA_API_BASE_URL = (process.env.IA_API_BASE_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const IDENTIFIER_RE = /^[A-Za-z0-9._-]{3,100}$/;

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }

  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId) {
    return jsonResponse({ ok: false, error: 'You must be signed in.' }, 401);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const { identifier, metadata } = (body ?? {}) as { identifier?: unknown; metadata?: unknown };
  if (typeof identifier !== 'string' || !IDENTIFIER_RE.test(identifier)) {
    return jsonResponse({ ok: false, error: 'A valid item identifier is required.' }, 400);
  }
  const submitted = normalizeSubmission(metadata);
  if (!submitted.ok) return jsonResponse({ ok: false, error: submitted.error }, 400);

  // WHO MAY EDIT, checked HERE as well as by the engine: the session user must be the item's
  // recorded creator, or an owner, administrator or moderator. The engine enforces the same rule
  // (an item with NO recorded owner can be changed only by staff). A missing item and one the
  // caller may not change get the same 404. The change is recorded under the caller's account.
  const editable = await getEditableItem(userId, identifier);
  if (!editable) {
    return jsonResponse({ ok: false, error: 'Item not found.' }, 404);
  }

  // The caller's own ias3 credential (issued on email verification). None ⇒ cannot edit.
  const creds = await recoverActiveSecret(userId);
  if (!creds) {
    return jsonResponse(
      { ok: false, error: 'Your account has no active key yet. Verify your email address first.' },
      403,
    );
  }
  const authorization = lowAuthHeader(creds.accessKey, creds.secret);

  // Current metadata, read AS THE CALLER (so their own private item resolves). A non-owner of a
  // private item gets the engine's "not found", exactly like an item that does not exist.
  const item = await fetchItem(identifier, authorization);
  if (item.darkened) {
    return jsonResponse({ ok: false, error: 'This item is unavailable and cannot be edited.' }, 451);
  }
  if (!item.found) {
    return jsonResponse({ ok: false, error: 'Item not found.' }, 404);
  }

  // The description is HTML: whatever was sent is rewritten to the few tags the item page shows
  // before it can be stored (a value that is already stored unchanged is not a write).
  const current = toValues(item.metadata);
  const { ops, changes } = buildPatch(current, cleanHtmlValues(current, submitted.values));
  if (ops.length === 0) return jsonResponse({ ok: true, changed: 0 }, 200);

  const form = new URLSearchParams();
  form.set('-patch', JSON.stringify(ops));
  form.set('-target', 'metadata');
  // The uploader: change, then record. Staff on someone else's item: record first, or no change.
  const result = await withRecord<{ ok: boolean; res: Response }>(
    editable.own,
    () => recordMetadataEdit(userId, identifier, changes),
    async () => {
      let upstream: Response;
      try {
        upstream = await itemsFetch(`${IA_API_BASE_URL}/metadata/${encodeURIComponent(identifier)}`, {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
        });
      } catch {
        return { ok: false, res: jsonResponse({ ok: false, error: 'The archive is not answering right now. Please try again in a moment.' }, 502) };
      }
      if (!upstream.ok) {
        // The engine's bare error shape is `{ "error": "…" }`; pass its reason through.
        let reason = 'The archive could not make this change right now. Please try again in a moment.';
        try {
          const data = (await upstream.json()) as { error?: unknown };
          if (typeof data.error === 'string' && data.error && upstream.status < 500) reason = data.error;
        } catch {
          /* non-JSON error body — keep the generic reason */
        }
        const status =
          upstream.status === 403
            ? 403
            : upstream.status === 451
              ? 451
              : upstream.status >= 500
                ? 502
                : 400;
        return { ok: false, res: jsonResponse({ ok: false, error: reason }, status) };
      }
      return { ok: true, res: jsonResponse({ ok: true, changed: changes.length }, 200) };
    },
  );
  return result.res;
}
