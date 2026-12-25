/**
 * Item reviews — `POST /api/review` (write/edit) and `DELETE /api/review` (remove own),
 * SAME-ORIGIN, SERVER-SIDE ONLY.
 *
 * Gate order mirrors the other write routes: `isSameOrigin` CSRF check FIRST, then the
 * IA_ENABLE_REVIEWS operator toggle (off ⇒ 404, the feature does not exist here), then a required
 * Better-Auth session (anonymous ⇒ 401, so reviews are attributable and not an anon spam vector).
 *
 * POST body: `{ identifier, rating (0–5; 0 = no rating, archive.org treats the star rating as
 * optional), title, body }` → upsert the caller's single review of the item (writing again edits it).
 * DELETE body: `{ identifier }` → remove the caller's own review.
 */
import { getSession } from '../../lib/session';
import { reviewsEnabled } from '../../lib/stats';
import { isSameOrigin, jsonResponse } from '../../lib/same-origin';
import {
  upsertReview,
  deleteReview,
  RATING_MIN,
  RATING_MAX,
  TITLE_MAX,
  BODY_MAX,
} from '../../lib/reviews';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function requireUser(req: Request): Promise<{ userId: string; email: string | null } | Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  if (!reviewsEnabled()) {
    return jsonResponse({ ok: false, error: 'Reviews are not enabled on this archive.' }, 404);
  }
  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId) {
    return jsonResponse({ ok: false, error: 'You must be signed in to review an item.' }, 401);
  }
  return { userId, email: session?.user?.email ?? null };
}

export async function POST(req: Request): Promise<Response> {
  const auth = await requireUser(req);
  if (auth instanceof Response) return auth;

  let body: { identifier?: unknown; rating?: unknown; title?: unknown; body?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }

  const identifier = typeof body.identifier === 'string' ? body.identifier.trim() : '';
  if (!identifier) {
    return jsonResponse({ ok: false, error: 'An item identifier is required.' }, 400);
  }
  // Rating is OPTIONAL (archive.org parity): a missing rating, or 0, means "no star rating". A set
  // rating must be a whole number in RATING_MIN..RATING_MAX.
  const rating = body.rating === undefined || body.rating === null ? 0 : body.rating;
  if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 0 || rating > RATING_MAX) {
    return jsonResponse(
      { ok: false, error: `Rating must be a whole number ${RATING_MIN}–${RATING_MAX}, or omitted.` },
      400,
    );
  }
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title || title.length > TITLE_MAX) {
    return jsonResponse({ ok: false, error: `A title is required (max ${TITLE_MAX} characters).` }, 400);
  }
  const text = typeof body.body === 'string' ? body.body.trim() : '';
  if (!text || text.length > BODY_MAX) {
    return jsonResponse({ ok: false, error: `Review text is required (max ${BODY_MAX} characters).` }, 400);
  }

  const outcome = await upsertReview({ userId: auth.userId, identifier, rating, title, body: text });
  if (outcome === 'no-item') {
    return jsonResponse({ ok: false, error: 'No such item.' }, 404);
  }
  return jsonResponse({ ok: true, outcome }, 200);
}

export async function DELETE(req: Request): Promise<Response> {
  const auth = await requireUser(req);
  if (auth instanceof Response) return auth;

  let body: { identifier?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const identifier = typeof body.identifier === 'string' ? body.identifier.trim() : '';
  if (!identifier) {
    return jsonResponse({ ok: false, error: 'An item identifier is required.' }, 400);
  }

  const outcome = await deleteReview(auth.userId, identifier);
  if (outcome === 'no-item') {
    return jsonResponse({ ok: false, error: 'No such item.' }, 404);
  }
  return jsonResponse({ ok: true, outcome }, 200);
}
