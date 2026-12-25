/**
 * Owner-only writes of the two ACCESS metadata keys — `access-restricted-item` (sign-in required to
 * download) and `locked-file` (per-file lock). SERVER-ONLY.
 *
 * Same shape as the metadata editor's save (`api/items/metadata/route.ts`): the session user must be
 * the item's recorded creator, and the write itself is an ias3 JSON-Patch sent to the ITEMS engine
 * with the caller's OWN keypair, so the engine stays the authority (keypair check, moderation
 * freeze). These keys are deliberately NOT editable in the free-text editor (`PROTECTED_KEYS`).
 */
import { itemsFetch } from './items-fetch';
import { fetchItem } from './api';
import { toValues } from './item-edit';
import { lowAuthHeader } from './ias3-upload';
import { recoverActiveSecret } from './keypair';
import { getEditableItem, recordMetadataEdit, withRecord } from './owner-manage';

const IA_API_BASE_URL = (process.env.IA_API_BASE_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');

export const IDENTIFIER_RE = /^[A-Za-z0-9._-]{3,100}$/;
/** Upper bound on locked files per item (the list lives in metadata). */
export const MAX_LOCKED_FILES = 500;

export interface AccessWriteResult {
  status: number;
  body: { ok: boolean; error?: string; changed?: boolean };
}

/**
 * Replace ONE access key's values on an item the session user may change (theirs, or any for staff). `next` receives the current
 * values and the item's real file names and returns the new values, or an error to refuse.
 */
export async function writeAccessKey(
  userId: string,
  identifier: string,
  key: 'access-restricted-item' | 'locked-file',
  next: (current: string[], fileNames: string[]) => string[] | { error: string; status?: number },
): Promise<AccessWriteResult> {
  // A missing item and someone else's item get the same 404.
  const editable = await getEditableItem(userId, identifier);
  if (!editable) {
    return { status: 404, body: { ok: false, error: 'Item not found.' } };
  }
  const creds = await recoverActiveSecret(userId);
  if (!creds) {
    return {
      status: 403,
      body: { ok: false, error: 'Your account has no active key yet. Verify your email address first.' },
    };
  }
  const authorization = lowAuthHeader(creds.accessKey, creds.secret);
  const item = await fetchItem(identifier, authorization);
  if (item.darkened) {
    return { status: 451, body: { ok: false, error: 'This item is unavailable and cannot be changed.' } };
  }
  if (!item.found) return { status: 404, body: { ok: false, error: 'Item not found.' } };

  const from = toValues(item.metadata)[key] ?? [];
  const wanted = next(from, (item.files ?? []).map((f) => f.name));
  if (!Array.isArray(wanted)) {
    return { status: wanted.status ?? 400, body: { ok: false, error: wanted.error } };
  }
  const to = wanted;
  // A lock says "only the uploader may have this file". Staff may add one to someone else's item,
  // never take one off: that would hand them, and everyone else, the file. (Staff who need the
  // file ask for it on the item's page, which is recorded.)
  if (!editable.own && key === 'locked-file') {
    const names = (item.files ?? []).map((f) => f.name);
    if (from.some((v) => names.includes(v) && !to.includes(v))) {
      return { status: 403, body: { ok: false, error: 'Only the person who uploaded this item can unlock its files.' } };
    }
  }
  if (from.length === to.length && from.every((v, i) => v === to[i])) {
    return { status: 200, body: { ok: true, changed: false } };
  }

  const op =
    to.length === 0
      ? { op: 'remove', path: `/${key}` }
      : { op: 'add', path: `/${key}`, value: to.length === 1 ? to[0]! : to };
  const form = new URLSearchParams();
  form.set('-patch', JSON.stringify([op]));
  form.set('-target', 'metadata');
  const result = await withRecord<{ ok: boolean; out: AccessWriteResult }>(
    editable.own,
    () => recordMetadataEdit(userId, identifier, [{ key, from, to }]),
    async () => {
      let upstream: Response;
      try {
        upstream = await itemsFetch(`${IA_API_BASE_URL}/metadata/${encodeURIComponent(identifier)}`, {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
        });
      } catch {
        return { ok: false, out: { status: 502, body: { ok: false, error: 'The archive is not answering right now. Please try again in a moment.' } } };
      }
      if (!upstream.ok) {
        let reason = 'The archive could not make this change right now. Please try again in a moment.';
        try {
          const data = (await upstream.json()) as { error?: unknown };
          // A refusal (4xx) carries a reason worth showing; a failure on our side (5xx) does not.
          if (typeof data.error === 'string' && data.error && upstream.status < 500) reason = data.error;
        } catch {
          /* keep the generic reason */
        }
        const status =
          upstream.status === 403 ? 403 : upstream.status === 451 ? 451 : upstream.status >= 500 ? 502 : 400;
        return { ok: false, out: { status, body: { ok: false, error: reason } } };
      }
      return { ok: true, out: { status: 200, body: { ok: true, changed: true } } };
    },
  );
  return result.out;
}
