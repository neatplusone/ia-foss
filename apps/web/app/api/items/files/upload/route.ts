/**
 * Add a file to an item from its file editor — `PUT /api/items/files/upload?identifier=X&name=a/b.txt`,
 * SAME-ORIGIN, signed in. The request body is the file itself; it is passed on to the items service
 * as it arrives (never read into memory, `lib/items-stream.ts`), so files of any size the archive
 * accepts can be added.
 * Answers `{ ok: true, name }` or `{ ok: false, error, retryAfter? }`.
 *
 * Only the file is sent: no metadata, no visibility, and no "make the item" header, so the item
 * stays as it is, and an item deleted meanwhile is not made again. A file of the same name is
 * replaced (its earlier version stays in the item's history).
 *
 * Who may: the item's uploader, or staff (`getEditableItem`); the items service checks again with
 * the person's own key, refuses the item's bookkeeping files, applies the size and storage limits,
 * and records staff adding to someone else's item with the file.
 */
import { fileNameProblem } from '@ia-foss/core';
import { itemsPutStream } from '../../../../lib/items-stream';
import { getSession } from '../../../../lib/session';
import { isSameOrigin, jsonResponse } from '../../../../lib/same-origin';
import { recoverActiveSecret } from '../../../../lib/keypair';
import { lowAuthHeader, s3Error, STORAGE_DOWN, storageDown } from '../../../../lib/ias3-upload';
import { addFileProblem, getEditableItem } from '../../../../lib/owner-manage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const IA_API_BASE_URL = (process.env.IA_API_BASE_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const IDENTIFIER_RE = /^[A-Za-z0-9._-]{3,100}$/;
const DOWN = 'The archive is not answering right now. Please try again in a moment.';

/** Seconds to wait from a "too many requests" answer: its header, its sentence, or half a minute. */
async function retryAfterOf(res: Response): Promise<number> {
  const header = Number(res.headers.get('retry-after'));
  if (Number.isFinite(header) && header > 0) return Math.min(Math.ceil(header), 600);
  const text = await res.text().catch(() => '');
  const said = /Retry in (\d+)\s*s/i.exec(text)?.[1];
  return said ? Math.min(Math.max(Number(said), 1), 600) : 30;
}

export async function PUT(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId) return jsonResponse({ ok: false, error: 'You must be signed in.' }, 401);
  if (session?.user?.emailVerified === false) {
    return jsonResponse({ ok: false, error: 'Verify your email address before adding files.' }, 403);
  }

  const url = new URL(req.url);
  const identifier = url.searchParams.get('identifier') ?? '';
  const name = url.searchParams.get('name') ?? '';
  if (!IDENTIFIER_RE.test(identifier)) {
    return jsonResponse({ ok: false, error: 'A valid item identifier is required.' }, 400);
  }
  const badName = fileNameProblem(name);
  if (badName) return jsonResponse({ ok: false, error: badName }, 400);
  const length = req.headers.get('content-length');
  if (length !== null && !/^\d+$/.test(length)) {
    return jsonResponse({ ok: false, error: 'The file’s size was not sent correctly.' }, 400);
  }

  // A missing item and someone else's item get the same 404.
  const owned = await getEditableItem(userId, identifier);
  if (!owned) return jsonResponse({ ok: false, error: 'Item not found.' }, 404);
  if (owned.darkened) {
    return jsonResponse({ ok: false, error: 'This item is unavailable and cannot be changed.' }, 451);
  }
  const clash = await addFileProblem(owned.id, name);
  if (clash) return jsonResponse({ ok: false, error: clash }, 409);

  const creds = await recoverActiveSecret(userId);
  if (!creds) {
    return jsonResponse(
      { ok: false, error: 'Your account has no active key yet. Verify your email address first.' },
      403,
    );
  }

  const headers: Record<string, string> = {
    authorization: lowAuthHeader(creds.accessKey, creds.secret),
    // Bytes, whatever the file is: the browser's own type (e.g. application/json) is not passed on.
    'content-type': 'application/octet-stream',
    // The file editor's name rules, checked again by the items service when the file is kept, so
    // a change made while it was on its way (a copy the archive made meanwhile) is caught too.
    'x-ia-file-editor': '1',
  };
  if (length !== null) headers['content-length'] = length;
  const path = name.split('/').map(encodeURIComponent).join('/');

  let upstream: Response;
  try {
    // Streamed through as it arrives (see items-stream.ts: not `fetch`, which Next would make read
    // the whole file first). The visitor giving up (`req.signal`) breaks it off, so nothing is kept.
    upstream = await itemsPutStream(
      `${IA_API_BASE_URL}/${encodeURIComponent(identifier)}/${path}`,
      headers,
      req.body,
      req.signal,
    );
  } catch {
    if (req.signal.aborted) return jsonResponse({ ok: false, error: 'The upload was cancelled.' }, 400);
    return jsonResponse({ ok: false, error: DOWN }, 502);
  }
  if (upstream.ok) return jsonResponse({ ok: true, name }, 200);

  const said = `“${name}” was not added`;
  if (upstream.status === 429) {
    const retryAfter = await retryAfterOf(upstream);
    return jsonResponse(
      { ok: false, error: `Too many files in a short time. Waiting ${retryAfter} seconds…`, retryAfter },
      429,
    );
  }
  if (upstream.status === 451) {
    return jsonResponse({ ok: false, error: 'This item is unavailable and cannot be changed.' }, 451);
  }
  if (storageDown(upstream)) return jsonResponse({ ok: false, error: `${said}. ${STORAGE_DOWN}` }, 503);
  if (upstream.status >= 500) return jsonResponse({ ok: false, error: `${said}. ${DOWN}` }, 502);
  const { code, message } = await s3Error(upstream);
  switch (code) {
    case 'NoSuchBucket':
      return jsonResponse({ ok: false, error: 'This item no longer exists.' }, 404);
    case 'EntityTooLarge':
      return jsonResponse({ ok: false, error: `${said}: it is larger than this archive accepts for one file.` }, 413);
    case 'QuotaExceeded':
      return jsonResponse(
        { ok: false, error: `${said}: the storage space of the account this item belongs to is full.` },
        403,
      );
    case 'NameConflict':
      return jsonResponse({ ok: false, error: `${said}: ${message || 'the name is taken.'}` }, 409);
    case 'IncompleteBody':
      return jsonResponse({ ok: false, error: `${said}: it did not arrive whole. Please try again.` }, 400);
    case 'AccessDenied':
      return jsonResponse({ ok: false, error: `${said}: you cannot add files to this item.` }, 403);
    default:
      return jsonResponse(
        { ok: false, error: `${said}${message ? `: ${message}` : '.'}` },
        upstream.status === 404 ? 404 : 400,
      );
  }
}
