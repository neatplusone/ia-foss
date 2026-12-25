/**
 * Same-origin PDF byte proxy for the in-browser document viewer — `GET /serve/{identifier}/{file}`.
 *
 * SECURITY-CRITICAL (public-mode boundary — CONTRACT §5 three-origin split / D29). ───────────────
 *
 * WHY THIS EXISTS. Raw file bytes are served from the isolated DOWNLOAD_ORIGIN with forced
 * `Content-Disposition: attachment` + `X-Content-Type-Options: nosniff` (routes/download.ts, D29),
 * so a browser pointed at a download URL DOWNLOADS the file instead of rendering it. pdf.js needs to
 * fetch the PDF bytes same-origin to render them, so this route re-serves exactly those bytes on the
 * APP_ORIGIN, inline, under a locked-down header set — WITHOUT ever becoming a general inline-bytes
 * hole in the D29 boundary.
 *
 * ENFORCEMENT (defence in depth; routes/download.ts stays THE authority):
 *   1. EXTENSION ALLOWLIST — only a `.pdf` file may ever render inline here. Anything else is a flat
 *      404. This is the hard D29 guard: no arbitrary/HTML/SVG bytes ever render inline on the app
 *      origin (where they'd run in the app's own security context).
 *   2. ANONYMOUS metadata read — the item is read with NO owner credential. The anonymous /metadata
 *      path serves only PUBLIC + UNLISTED items; a PRIVATE item reads back as not-found ({}), and a
 *      DARKENED item reads back as a 451 tombstone. So a non-public or darkened item never advances
 *      past this check — we deliberately do NOT do an owner-aware read, so an item's bytes can never
 *      stream inline on the app origin just because its owner happens to be the viewer.
 *   3. FILE-LIST MATCH — the requested path must name a REAL file of the item whose extension is
 *      `.pdf`, checked against the authoritative file list (not just the URL text), so a crafted
 *      path can't coax bytes out of some non-listed location.
 *   4. LOGIN-GATED (access-restricted-item) items — mirror the details page: mint a short-lived
 *      signed download token ONLY for a signed-in viewer; an anonymous request to a restricted item
 *      is refused here (403) and the download route refuses it independently.
 *   5. REAL FETCH through the existing `downloadUrl()` helper, so routes/download.ts remains the
 *      single byte-enforcement point (it re-checks darken / visibility / state / restricted-token).
 *      A non-200 upstream NEVER streams — it maps to 404/403.
 *   6. RE-SERVE INLINE with a minimal header set that OVERRIDES the download origin's forced
 *      attachment: `application/pdf` + `nosniff` + `inline` + `Content-Security-Policy: default-src
 *      'none'`. Even if a non-PDF slipped through (it can't), `default-src 'none'` means the response
 *      can load no subresource, run no script and frame nothing.
 */
import { internalDownloadUrl, fetchItem, fetchItemForViewer } from '../../../lib/api';
import { itemsFetch } from '../../../lib/items-fetch';
import { getSession } from '../../../lib/session';
import { isItemRestricted, mintDownloadToken, lockedFilesOf, mintLockedFileToken } from '../../../lib/download-token';
import { getOwnedItem } from '../../../lib/owner-manage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** A non-disclosing plain-text refusal (same shape for every blocked case, so nothing leaks). */
function deny(status: 403 | 404): Response {
  return new Response(status === 403 ? 'Forbidden' : 'Not found', {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
      'cache-control': 'private, no-store',
    },
  });
}

/** Only files ending in `.pdf` (case-insensitive) may render inline — the D29 allowlist. */
function isPdfName(name: string): boolean {
  return /\.pdf$/i.test(name);
}

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ identifier: string; path?: string[] }> },
): Promise<Response> {
  const { identifier, path } = await ctx.params;
  // Next decodes dynamic/catch-all params, so the segments are the real file-name parts; join them
  // back into the item-relative path (`downloadUrl` re-encodes each segment when building the URL).
  const filename = (path ?? []).join('/');

  // 1. Extension allowlist (hard D29 guard) — non-.pdf never renders inline on the app origin.
  if (!filename || !isPdfName(filename)) return deny(404);

  // 2. Anonymous metadata read — the public boundary. Private ⇒ not found; darkened ⇒ tombstone.
  //    Either way we never advance to streaming bytes for a non-public or darkened item.
  //    The one exception: the signed-in OWNER of a PRIVATE item may read their own document. That
  //    is decided by a database check that they created it, never by anything in the request.
  let item = await fetchItem(identifier);
  let ownerOfPrivate = false;
  if (!item.found && !item.darkened && !item.error) {
    const uid = (await getSession())?.user?.id;
    const owned = uid ? await getOwnedItem(uid, identifier) : null;
    if (uid && owned?.visibility === 'private') {
      item = await fetchItemForViewer(identifier, uid);
      ownerOfPrivate = item.found === true;
    }
  }
  if (!item.found || item.darkened) return deny(404);

  // 3. The requested path must be a REAL .pdf file of this item (authoritative file list).
  const match = (item.files ?? []).find((f) => f.name === filename);
  if (!match || !isPdfName(match.name)) return deny(404);

  // 4. Login-gated (access-restricted-item): bytes require a signed-in viewer. Mint a signed token
  //    ONLY for a signed-in viewer; refuse an anonymous (locked) request outright.
  //    A LOCKED file (per-file lock), or one made from a locked file, is stricter: only the item's
  //    owner, who gets a locked-scope token.
  let token: string | undefined;
  if (ownerOfPrivate) {
    token = mintLockedFileToken(identifier, filename) ?? undefined;
  } else if (lockedFilesOf(item.metadata, item.files ?? []).has(filename)) {
    const session = await getSession();
    const uid = session?.user?.id;
    if (!uid || !(await getOwnedItem(uid, identifier))) return deny(403);
    token = mintLockedFileToken(identifier, filename) ?? undefined;
  } else if (isItemRestricted(item.metadata)) {
    const session = await getSession();
    if (!session?.user?.id) return deny(403); // locked — never stream to an anonymous viewer
    token = mintDownloadToken(identifier, filename) ?? undefined;
  }

  // 5. Fetch the real bytes from the download origin via the existing helper, so routes/download.ts
  //    stays the single enforcement point. A non-200 (private/darkened/missing/restricted) never
  //    streams: it is mapped to the matching non-disclosing refusal.
  let upstream: Response;
  try {
    // Internal address, naming the visitor: the request counts against THEIR allowance, not one
    // shared by everybody reading a document.
    upstream = await itemsFetch(internalDownloadUrl(identifier, filename, token), {
      cache: 'no-store',
      // Confine the fetch to the download origin: never follow a redirect to another host (SSRF
      // defence in depth — the download route has no redirect today, so this only hardens it).
      redirect: 'error',
      headers: { accept: 'application/pdf' },
    });
  } catch {
    return deny(404); // download origin unreachable — treat as not found, never a half-open stream
  }
  if (!upstream.ok || !upstream.body) {
    return deny(upstream.status === 403 ? 403 : 404);
  }

  // 6. Re-serve INLINE, same-origin, with a locked-down header set that overrides the download
  //    origin's forced attachment. `nosniff` + the fixed `application/pdf` type + `default-src 'none'`
  //    keep the D29 boundary intact: these bytes can only ever be a PDF pdf.js fetches — never a
  //    script, frame or subresource in the app's security context.
  const headers = new Headers({
    'content-type': 'application/pdf',
    'content-disposition': 'inline',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'",
    'cache-control': 'private, no-store',
  });
  const length = upstream.headers.get('content-length');
  if (length) headers.set('content-length', length);

  // Pipe the upstream web ReadableStream straight through — no full-file buffer in the proxy.
  return new Response(upstream.body, { status: 200, headers });
}
