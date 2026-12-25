/**
 * User Lists write API — `POST /api/list`, SAME-ORIGIN, SERVER-SIDE ONLY.
 *
 * Gate order is IDENTICAL to the other write routes (favorites/reviews): the CSRF / same-origin
 * check runs FIRST, then the IA_ENABLE_LISTS operator toggle (off ⇒ 404, the feature does not exist
 * on this instance), then a REQUIRED Better-Auth session (anonymous ⇒ 401, so a list is always owned
 * by a real account and is never an anon write vector). Keeping the write on APP_ORIGIN means the
 * session cookie never travels to the ITEMS API cross-origin (CONTRACT §5, 3-origin isolation); the
 * `items.list` / `items.list_item` rows are written here via Prisma.
 *
 * NOTE FOR THE SECURITY REVIEW — one deliberate deviation from the *favorites* route it mirrors:
 * `/api/favorite` INLINES its own same-origin guard and (unlike this route) adds `x-forwarded-host`
 * to the trusted host set. `app/lib/same-origin.ts` documents why that is a CSRF BYPASS
 * (`x-forwarded-host` is client-settable, so `Origin: evil` + `X-Forwarded-Host: evil` would pass),
 * and the NEWER `/api/review` route already uses the shared, hardened `isSameOrigin` instead. This
 * route follows the reviews route and uses the shared guard — same posture as favorites, minus the
 * x-forwarded-host hole. The guard semantics (Origin must name a host we answer on; an absent Origin
 * falls through to the SameSite-cookie + session check and so cannot bypass auth) are otherwise
 * identical to favorites. Flagging it loudly as requested.
 *
 * A single POST carries an `action` discriminator (mirrors favorites' single-POST shape):
 *   { action: 'create', title, description?, identifier? } → create a (private) list; when
 *       `identifier` is present also add that item to the new list (atomic create-and-add for the
 *       popover's "create new list" flow). → { ok, list, inList }
 *   { action: 'add',    listId, identifier }               → add an item to a list    → { ok, outcome }
 *   { action: 'remove', listId, identifier }               → remove an item from a list → { ok, outcome }
 *
 * Ownership is enforced in the lib (every list mutation is scoped by the session userId); the route
 * never trusts a client-supplied `listId` as proof of ownership. A list the caller does not own is
 * reported as 404 "No such list." — the SAME shape as a genuinely missing list, so the response never
 * reveals whether another user's list id exists.
 */
import { getSession } from '../../lib/session';
import { listsEnabled } from '../../lib/stats';
import { isSameOrigin, jsonResponse } from '../../lib/same-origin';
import {
  createList,
  addItemToList,
  removeItemFromList,
  LIST_TITLE_MAX,
  LIST_DESCRIPTION_MAX,
  type ListSummary,
} from '../../lib/lists';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Shared gate for every list write: same-origin → feature toggle → required session. */
async function requireUser(req: Request): Promise<{ userId: string } | Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  if (!listsEnabled()) {
    return jsonResponse({ ok: false, error: 'Lists are not enabled on this archive.' }, 404);
  }
  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId) {
    return jsonResponse({ ok: false, error: 'You must be signed in to use lists.' }, 401);
  }
  return { userId };
}

export async function POST(req: Request): Promise<Response> {
  const auth = await requireUser(req);
  if (auth instanceof Response) return auth;
  const { userId } = auth;

  let body: {
    action?: unknown;
    title?: unknown;
    description?: unknown;
    listId?: unknown;
    identifier?: unknown;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const action = typeof body.action === 'string' ? body.action : '';

  // --- create a list (optionally adding an item to it in the same request) --------------------
  if (action === 'create') {
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title || title.length > LIST_TITLE_MAX) {
      return jsonResponse(
        { ok: false, error: `A list title is required (max ${LIST_TITLE_MAX} characters).` },
        400,
      );
    }
    const rawDesc = typeof body.description === 'string' ? body.description.trim() : '';
    if (rawDesc.length > LIST_DESCRIPTION_MAX) {
      return jsonResponse(
        { ok: false, error: `A list description may be at most ${LIST_DESCRIPTION_MAX} characters.` },
        400,
      );
    }
    const description = rawDesc || null;

    const list: ListSummary = await createList(userId, title, description);

    // Optional atomic "create then add" for the popover: if an identifier is supplied, add it to the
    // just-created (owned) list. A missing item does NOT fail list creation — the list stands empty.
    let inList = false;
    const identifier = typeof body.identifier === 'string' ? body.identifier.trim() : '';
    if (identifier) {
      const outcome = await addItemToList(userId, list.id, identifier);
      if (outcome === 'added' || outcome === 'duplicate') {
        inList = true;
        list.itemCount = 1;
      }
    }
    return jsonResponse({ ok: true, list, inList }, 200);
  }

  // --- add / remove an item to/from an existing (owned) list ----------------------------------
  if (action === 'add' || action === 'remove') {
    const listId = typeof body.listId === 'string' ? body.listId.trim() : '';
    if (!listId) {
      return jsonResponse({ ok: false, error: 'A list id is required.' }, 400);
    }
    const identifier = typeof body.identifier === 'string' ? body.identifier.trim() : '';
    if (!identifier) {
      return jsonResponse({ ok: false, error: 'An item identifier is required.' }, 400);
    }

    const outcome =
      action === 'add'
        ? await addItemToList(userId, listId, identifier)
        : await removeItemFromList(userId, listId, identifier);

    // 'no-list' covers both "does not exist" and "not owned by this user" — reported identically so
    // the response never leaks the existence of a foreign list id (ownership is the invariant).
    if (outcome === 'no-list') {
      return jsonResponse({ ok: false, error: 'No such list.' }, 404);
    }
    if (outcome === 'no-item') {
      return jsonResponse({ ok: false, error: 'No such item.' }, 404);
    }
    // 'added' | 'duplicate' (add) or 'removed' | 'none' (remove): all idempotent successes. The
    // button's checked state is derived from the action, so a duplicate add / absent remove is fine.
    const inList = outcome === 'added' || outcome === 'duplicate';
    return jsonResponse({ ok: true, outcome, inList }, 200);
  }

  return jsonResponse(
    { ok: false, error: 'Unknown action. Expected "create", "add", or "remove".' },
    400,
  );
}
