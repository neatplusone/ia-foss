/**
 * Rename files, or move them into folders — `POST /api/items/files/rename`, SAME-ORIGIN, signed in.
 * Body: `{ identifier, moves: [{ from, to }] }`; a folder is the part of a name before a `/`.
 * Answers `{ ok, renamed: [{ from, to }] }` (with the derived files that went along), or
 * `{ ok: false, error }`: all or nothing.
 *
 * The session only says who is asking. Whether they may (their own item, or anyone's for staff),
 * which names are allowed, and the record of the change are the items service's
 * (apps/api repo/itemFiles.ts).
 */
import { isSameOrigin, jsonResponse } from '../../../../lib/same-origin';
import { getSession } from '../../../../lib/session';
import { renameItemFiles } from '../../../../lib/admin-items';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const IDENTIFIER_RE = /^[A-Za-z0-9._-]{3,100}$/;
const MAX_MOVES = 500;

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const userId = (await getSession())?.user?.id;
  if (!userId) return jsonResponse({ ok: false, error: 'You must be signed in.' }, 401);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const { identifier, moves } = (body ?? {}) as { identifier?: unknown; moves?: unknown };
  if (typeof identifier !== 'string' || !IDENTIFIER_RE.test(identifier)) {
    return jsonResponse({ ok: false, error: 'A valid item identifier is required.' }, 400);
  }
  if (!Array.isArray(moves) || moves.length === 0) return jsonResponse({ ok: false, error: 'Nothing to rename.' }, 400);
  if (moves.length > MAX_MOVES) {
    return jsonResponse({ ok: false, error: `At most ${MAX_MOVES} files can be renamed at a time.` }, 400);
  }
  const clean: Array<{ from: string; to: string }> = [];
  for (const m of moves) {
    const o = (m && typeof m === 'object' ? m : {}) as Record<string, unknown>;
    if (typeof o.from !== 'string' || typeof o.to !== 'string' || !o.from || !o.to || o.from.length > 1024 || o.to.length > 1024) {
      return jsonResponse({ ok: false, error: 'One of the files has no valid name.' }, 400);
    }
    clean.push({ from: o.from, to: o.to });
  }
  const result = await renameItemFiles(userId, identifier, clean);
  return jsonResponse(result.body, result.status);
}
