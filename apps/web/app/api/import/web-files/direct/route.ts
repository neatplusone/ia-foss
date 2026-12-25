/**
 * Captures made elsewhere, added STRAIGHT TO THE WAYBACK from the import page (the default,
 * `IA_WEB_FILE_IMPORT` unset or `wayback`) — `PUT|GET|DELETE /api/import/web-files/direct`,
 * SAME-ORIGIN, importers only (owners, administrators, accounts given the import permission).
 * No item is made: the web archive keeps the file and shows its pages until it is removed here.
 *
 * PUT `?name=f.wacz&visibility=public` — the body is the file, streamed through as it arrives.
 * GET — the files added this way, newest first, with how each is getting on and its sites.
 * DELETE `?id=file-…` — takes a file out again, with its pages.
 */
import { defaultVisibility, isVisibilityAllowed } from '@ia-foss/core';
import { itemsPutStream } from '../../../../lib/items-stream';
import { requireImporter } from '../../../../lib/roles';
import { isSameOrigin, jsonResponse } from '../../../../lib/same-origin';
import { isUploadVisibility } from '../../../../lib/upload-preset';
import { webEngineHeaders } from '../../../../lib/web-engine-auth';
import { webFileMode } from '../../../../lib/web-file-mode';
import { isWebFile } from '../../../../import/web-file';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const WEB_BASE = (process.env.IA_WEB_BASE_URL ?? 'http://127.0.0.1:8081').replace(/\/$/, '');
const DENIED = 'You do not have permission to import.';
const DOWN = 'The web archive is not answering right now. Please try again in a moment.';
const ID_RE = /^file-[a-z0-9]{10,34}$/;
// The web archive answered, but refused this website: the two do not share the same
// IA_FOSS_INTERNAL_TOKEN. Not "not answering" — retrying cannot help, the setup has to change.
const REFUSED =
  'The web archive refused this website’s request: the two are not set up with the same shared secret (IA_FOSS_INTERNAL_TOKEN). An administrator has to fix the setup.';

/** What to tell the person when the web archive answered with an error. */
function engineFailure(status: number): Response {
  if (status === 401 || status === 403) return jsonResponse({ ok: false, error: REFUSED }, 502);
  return jsonResponse({ ok: false, error: `${DOWN} (The web archive answered ${status}.)` }, 502);
}

async function gate(req: Request, write: boolean): Promise<Response | null> {
  if (write && !isSameOrigin(req)) return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  if (!(await requireImporter())) return jsonResponse({ ok: false, error: DENIED }, 403);
  if (write && webFileMode() !== 'wayback') {
    return jsonResponse({ ok: false, error: 'This archive keeps these files in items.' }, 409);
  }
  return null;
}

async function errorOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return typeof body?.error === 'string' ? body.error : '';
}

export async function PUT(req: Request): Promise<Response> {
  const denied = await gate(req, true);
  if (denied) return denied;
  const url = new URL(req.url);
  const name = (url.searchParams.get('name') ?? '').trim();
  if (!isWebFile(name) || name.length > 1024 || /[\\/]/.test(name)) {
    return jsonResponse({ ok: false, error: 'Choose a .wacz, .warc or .warc.gz file.' }, 400);
  }
  const visRaw = url.searchParams.get('visibility') ?? '';
  const visibility = isUploadVisibility(visRaw) ? visRaw : defaultVisibility();
  if (!isVisibilityAllowed(visibility)) {
    return jsonResponse({ ok: false, error: `This archive does not allow ${visibility} pages. Choose another.` }, 400);
  }
  const length = req.headers.get('content-length');
  if (length === null || !/^\d+$/.test(length)) {
    return jsonResponse({ ok: false, error: 'The file’s size was not sent correctly.' }, 400);
  }
  const q = new URLSearchParams({ filename: name, visibility });
  let res: Response;
  try {
    res = await itemsPutStream(
      `${WEB_BASE}/internal/web-files?${q.toString()}`,
      { 'content-type': 'application/octet-stream', 'content-length': length, ...webEngineHeaders() },
      req.body,
      req.signal,
    );
  } catch {
    if (req.signal.aborted) return jsonResponse({ ok: false, error: 'The upload was cancelled.' }, 400);
    return jsonResponse({ ok: false, error: DOWN }, 502);
  }
  if (res.ok) {
    const body = (await res.json().catch(() => ({}))) as { id?: unknown };
    return jsonResponse({ ok: true, id: typeof body.id === 'string' ? body.id : null }, 200);
  }
  if (res.status === 401 || res.status === 403) {
    return jsonResponse({ ok: false, error: `“${name}” was not added. ${REFUSED}` }, 502);
  }
  if (res.status >= 500 && res.status !== 503) {
    return jsonResponse({ ok: false, error: `“${name}” was not added. ${DOWN} (The web archive answered ${res.status}.)` }, 502);
  }
  const said = await errorOf(res);
  if (res.status === 413) {
    return jsonResponse({ ok: false, error: `“${name}” is larger than this archive takes.` }, 413);
  }
  return jsonResponse({ ok: false, error: `“${name}” was not added${said ? `: ${said}` : '.'}` }, res.status === 503 ? 503 : 400);
}

export async function GET(req: Request): Promise<Response> {
  const denied = await gate(req, false);
  if (denied) return denied;
  try {
    const res = await fetch(`${WEB_BASE}/internal/web-files`, {
      cache: 'no-store',
      headers: webEngineHeaders(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return engineFailure(res.status);
    const body = (await res.json()) as { files?: unknown };
    return jsonResponse({ ok: true, files: Array.isArray(body.files) ? body.files : [] }, 200);
  } catch {
    return jsonResponse({ ok: false, error: DOWN }, 502);
  }
}

export async function DELETE(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  if (!(await requireImporter())) return jsonResponse({ ok: false, error: DENIED }, 403);
  const id = new URL(req.url).searchParams.get('id') ?? '';
  if (!ID_RE.test(id)) return jsonResponse({ ok: false, error: 'No such file.' }, 404);
  try {
    const res = await fetch(`${WEB_BASE}/internal/web-files/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      cache: 'no-store',
      headers: webEngineHeaders(),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) return jsonResponse({ ok: false, error: 'No such file.' }, 404);
    if (!res.ok) return engineFailure(res.status);
    return jsonResponse({ ok: true }, 200);
  } catch {
    return jsonResponse({ ok: false, error: DOWN }, 502);
  }
}
