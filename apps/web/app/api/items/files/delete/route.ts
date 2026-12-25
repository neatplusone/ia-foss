/**
 * Owner file delete — `POST /api/items/files/delete` (owner file manager, `/edit/{id}/files`).
 *
 * Body: `{ identifier, filename }`. Response: `{ ok }`.
 *
 * Same-origin + session + web-side ownership (the session user must be the item's recorded creator —
 * the engine applies the same owner rule again; an ownerless item is staff-only there), then an ias3
 * `DELETE /{identifier}/{filename}` to the ITEMS engine with the user's OWN keypair. The engine
 * re-authorizes, refuses system sidecars and moderator-frozen items, and performs the delete. Only
 * the session user's credential is ever presented. The delete is recorded in the audit log.
 */
import { itemsFetch } from '../../../../lib/items-fetch';
import { getSession } from '../../../../lib/session';
import { isSameOrigin, jsonResponse } from '../../../../lib/same-origin';
import { recoverActiveSecret } from '../../../../lib/keypair';
import { lowAuthHeader } from '../../../../lib/ias3-upload';
import { getEditableItem, recordFileDelete, withRecord } from '../../../../lib/owner-manage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const IA_API_BASE_URL = (process.env.IA_API_BASE_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const IDENTIFIER_RE = /^[A-Za-z0-9._-]{3,100}$/;

/** A relative item path: no empty / `.` / `..` segments, no backslash or control characters. */
function isSafeFilename(name: string): boolean {
  if (name.length === 0 || name.length > 1024) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(name)) return false;
  return name.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId) return jsonResponse({ ok: false, error: 'You must be signed in.' }, 401);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const { identifier, filename } = (body ?? {}) as { identifier?: unknown; filename?: unknown };
  if (typeof identifier !== 'string' || !IDENTIFIER_RE.test(identifier)) {
    return jsonResponse({ ok: false, error: 'A valid item identifier is required.' }, 400);
  }
  if (typeof filename !== 'string' || !isSafeFilename(filename)) {
    return jsonResponse({ ok: false, error: 'A valid file name is required.' }, 400);
  }

  // A missing item and someone else's item get the same 404.
  const owned = await getEditableItem(userId, identifier);
  if (!owned) return jsonResponse({ ok: false, error: 'Item not found.' }, 404);
  if (owned.darkened) {
    return jsonResponse({ ok: false, error: 'This item is unavailable and cannot be changed.' }, 451);
  }

  const creds = await recoverActiveSecret(userId);
  if (!creds) {
    return jsonResponse(
      { ok: false, error: 'Your account has no active key yet. Verify your email address first.' },
      403,
    );
  }

  // The uploader: delete, then record. Staff on someone else's item: record first, or no delete.
  const result = await withRecord<{ ok: boolean; res: Response }>(
    owned.own,
    () => recordFileDelete(userId, identifier, filename),
    async () => {
      const path = filename.split('/').map(encodeURIComponent).join('/');
      let upstream: Response;
      try {
        upstream = await itemsFetch(`${IA_API_BASE_URL}/${encodeURIComponent(identifier)}/${path}`, {
          method: 'DELETE',
          headers: { authorization: lowAuthHeader(creds.accessKey, creds.secret) },
        });
      } catch {
        return { ok: false, res: jsonResponse({ ok: false, error: 'The archive is not answering right now. Please try again in a moment.' }, 502) };
      }
      if (!upstream.ok) {
        const error =
          upstream.status === 404
            ? 'That file is not in this item (it may already have been deleted).'
            : upstream.status === 403
              ? 'This file cannot be deleted.'
              : upstream.status === 451
                ? 'This item is unavailable and cannot be changed.'
                : upstream.status === 429
                  ? 'Too many changes in a short time. Please wait a moment and try again.'
                  : 'The archive could not make this change right now. Please try again in a moment.';
        const status = [403, 404, 429, 451].includes(upstream.status) ? upstream.status : 502;
        return { ok: false, res: jsonResponse({ ok: false, error }, status) };
      }
      return { ok: true, res: jsonResponse({ ok: true }, 200) };
    },
  );
  return result.res;
}
