/**
 * Lock / unlock one file — `POST /api/items/files/lock`, SAME-ORIGIN, owner only.
 *
 * Body `{ identifier, filename, locked: boolean }`. A locked file stays in the listing with a lock
 * icon, but only the item's owner can download it (archive.org: "Files marked with lock are not
 * available for download"). The list is the item's `locked-file` metadata; the ITEMS engine enforces
 * it on every byte route. Only a file that really exists in the item can be locked; unlocking a name
 * that is no longer a file is allowed (it clears a stale entry).
 */
import { getSession } from '../../../../lib/session';
import { isSameOrigin, jsonResponse } from '../../../../lib/same-origin';
import { IDENTIFIER_RE, MAX_LOCKED_FILES, writeAccessKey } from '../../../../lib/owner-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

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
  const { identifier, filename, locked } = (body ?? {}) as {
    identifier?: unknown;
    filename?: unknown;
    locked?: unknown;
  };
  if (typeof identifier !== 'string' || !IDENTIFIER_RE.test(identifier)) {
    return jsonResponse({ ok: false, error: 'A valid item identifier is required.' }, 400);
  }
  if (typeof filename !== 'string' || filename.length === 0 || filename.length > 1024) {
    return jsonResponse({ ok: false, error: 'A file name is required.' }, 400);
  }
  if (typeof locked !== 'boolean') {
    return jsonResponse({ ok: false, error: '"locked" must be true or false.' }, 400);
  }
  const system = new Set([`${identifier}_meta.xml`, `${identifier}_files.xml`]);
  const result = await writeAccessKey(userId, identifier, 'locked-file', (current, fileNames) => {
    const set = new Set(current);
    if (!locked) {
      set.delete(filename);
    } else {
      if (system.has(filename)) return { error: 'System files cannot be locked.' };
      if (!fileNames.includes(filename)) return { error: 'File not found.', status: 404 };
      set.add(filename);
      if (set.size > MAX_LOCKED_FILES) {
        return { error: `At most ${MAX_LOCKED_FILES} files can be locked in one item.` };
      }
    }
    // Keep the stored list tidy: only names that are still files, in a stable order.
    return [...set].filter((n) => n === filename || fileNames.includes(n)).sort();
  });
  return jsonResponse(result.body, result.status);
}
