/**
 * Captures made elsewhere, added from the import page — `POST|GET /api/import/web-files`,
 * SAME-ORIGIN, importers only (owners, administrators, accounts given the import permission).
 *
 * POST `{ filenames, visibility?, item? }` gives the item the files go into: `item`, when it names
 * one this person may change, or else a NEW item named after the first file (address made free
 * with -2, -3… when taken). Answers `{ ok, identifier, created }`. The files themselves are then
 * sent one by one to `/api/items/files/upload`, which streams them in; an uploaded WARC/WACZ in an
 * importer's item goes into the Wayback on its own (the items service's web-source runner).
 *
 * GET `?identifier=X&name=f.wacz` says how that file is getting on: `{ ok, state, pages, note }`,
 * `state` null while it has not been picked up.
 *
 * Only when the operator chose `IA_WEB_FILE_IMPORT=item`; by default such files go straight into
 * the Wayback (`./direct`).
 */
import { defaultVisibility, isVisibilityAllowed } from '@ia-foss/core';
import { getPrisma } from '@ia-foss/db';
import { itemsFetch } from '../../../lib/items-fetch';
import { lowAuthHeader, metadataToIas3Headers, s3ErrorMessage, isReservedIdentifier } from '../../../lib/ias3-upload';
import { recoverActiveSecret } from '../../../lib/keypair';
import { getEditableItem } from '../../../lib/owner-manage';
import { requireImporter } from '../../../lib/roles';
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { getSession } from '../../../lib/session';
import { isUploadVisibility } from '../../../lib/upload-preset';
import { isWebFile, newItemFor, nextSlug } from '../../../import/web-file';
import { webEngineHeaders } from '../../../lib/web-engine-auth';
import { webFileMode } from '../../../lib/web-file-mode';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const WEB_BASE = (process.env.IA_WEB_BASE_URL ?? 'http://127.0.0.1:8081').replace(/\/$/, '');
const IA_API_BASE_URL = (process.env.IA_API_BASE_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const IDENTIFIER_RE = /^[A-Za-z0-9._-]{3,100}$/;
const DENIED = 'You do not have permission to import.';
const DOWN = 'The archive is not answering right now. Please try again in a moment.';

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  const principal = await requireImporter();
  if (!principal) return jsonResponse({ ok: false, error: DENIED }, 403);
  if (webFileMode() !== 'item') {
    return jsonResponse({ ok: false, error: 'This archive adds these files straight to the Wayback.' }, 409);
  }

  let body: { filenames?: unknown; visibility?: unknown; item?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const filenames = Array.isArray(body.filenames) ? body.filenames.filter((f): f is string => typeof f === 'string') : [];
  if (filenames.length === 0 || filenames.some((f) => !isWebFile(f))) {
    return jsonResponse({ ok: false, error: 'Choose .warc, .warc.gz or .wacz files.' }, 400);
  }

  // Into an item that is already here.
  const into = typeof body.item === 'string' ? body.item.trim().replace(/^.*\/details\//, '').replace(/[/?#].*$/, '') : '';
  if (into) {
    const owned = IDENTIFIER_RE.test(into) ? await getEditableItem(principal.userId, into) : null;
    if (!owned) return jsonResponse({ ok: false, error: `There is no item “${into}” that you can add files to.` }, 404);
    if (owned.darkened) return jsonResponse({ ok: false, error: 'This item is unavailable and cannot be changed.' }, 451);
    return jsonResponse({ ok: true, identifier: owned.identifier, created: false }, 200);
  }

  const visRaw = typeof body.visibility === 'string' ? body.visibility : '';
  const visibility = isUploadVisibility(visRaw) ? visRaw : defaultVisibility();
  if (!isVisibilityAllowed(visibility)) {
    return jsonResponse({ ok: false, error: `This archive does not allow ${visibility} items. Choose another.` }, 400);
  }
  const creds = await recoverActiveSecret(principal.userId);
  if (!creds) {
    return jsonResponse({ ok: false, error: 'Your account has no active key yet. Verify your email address first.' }, 403);
  }

  const { title, slug } = newItemFor(filenames);
  const meta: Record<string, string[]> = { title: [title], mediatype: ['web'] };
  const uploaderName = (await getSession())?.user?.name?.trim();
  if (uploaderName) meta.uploader = [uploaderName];
  const headers = {
    authorization: lowAuthHeader(creds.accessKey, creds.secret),
    'x-archive-auto-make-bucket': '1',
    // A new item or nothing: an address in use is never written over.
    'x-ia-create-only': '1',
    'x-archive-visibility': visibility,
    ...metadataToIas3Headers(meta),
  };
  for (let attempt = 0; attempt < 8; attempt++) {
    const identifier = attempt === 0 ? slug : nextSlug(slug, attempt);
    if (isReservedIdentifier(identifier)) continue;
    let res: Response;
    try {
      res = await itemsFetch(`${IA_API_BASE_URL}/${encodeURIComponent(identifier)}`, { method: 'PUT', headers });
    } catch {
      return jsonResponse({ ok: false, error: DOWN }, 502);
    }
    if (res.status === 409) continue;
    if (res.ok) return jsonResponse({ ok: true, identifier, created: true }, 200);
    if (res.status >= 500) return jsonResponse({ ok: false, error: DOWN }, 502);
    return jsonResponse({ ok: false, error: `The item could not be made: ${await s3ErrorMessage(res)}` }, res.status);
  }
  return jsonResponse({ ok: false, error: 'Could not find a free address for the new item. Rename the file and try again.' }, 409);
}

/** The sites the file's pages are from, most pages first (none when the web archive is not answering). */
async function sitesOf(sourceId: string): Promise<{ host: string; pages: number }[]> {
  try {
    const res = await fetch(`${WEB_BASE}/internal/sources/${encodeURIComponent(sourceId)}/sites`, {
      cache: 'no-store',
      headers: webEngineHeaders(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { sites?: unknown };
    return Array.isArray(body.sites)
      ? body.sites.filter(
          (s): s is { host: string; pages: number } =>
            typeof s === 'object' && s !== null && typeof (s as { host?: unknown }).host === 'string' && typeof (s as { pages?: unknown }).pages === 'number',
        )
      : [];
  } catch {
    return [];
  }
}

export async function GET(req: Request): Promise<Response> {
  const principal = await requireImporter();
  if (!principal) return jsonResponse({ ok: false, error: DENIED }, 403);
  const url = new URL(req.url);
  const identifier = url.searchParams.get('identifier') ?? '';
  const name = url.searchParams.get('name') ?? '';
  const owned = IDENTIFIER_RE.test(identifier) ? await getEditableItem(principal.userId, identifier) : null;
  if (!owned || !name) return jsonResponse({ ok: false, error: 'Item not found.' }, 404);
  const prisma = getPrisma();
  const file = await prisma.itemFile.findFirst({
    where: { itemId: owned.id, filename: name },
    select: { currentRevisionId: true },
  });
  if (!file?.currentRevisionId) return jsonResponse({ ok: false, error: 'File not found.' }, 404);
  const row = await prisma.webSource.findUnique({
    where: { revisionId: file.currentRevisionId },
    select: { id: true, webState: true, pages: true, note: true, desired: true },
  });
  const state = row ? (row.desired === 'publish' ? row.webState : 'withdrawn') : null;
  return jsonResponse(
    {
      ok: true,
      state,
      pages: row?.pages ?? null,
      note: row?.note ?? null,
      sites: row && state === 'published' ? await sitesOf(row.id) : [],
    },
    200,
  );
}
