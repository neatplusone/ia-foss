/**
 * Moderation action — `POST /api/moderation`, SAME-ORIGIN, SERVER-SIDE ONLY, ROLE-GATED.
 *
 * Gate order (same shape as the other write routes, plus a role check):
 *   1. `isSameOrigin` CSRF check — FIRST, before any auth/DB work.
 *   2. `requireRole(['moderator','admin'])` — a non-privileged caller (anon / viewer / uploader)
 *      gets 403 and NOTHING is mutated. This is the hard gate: only a moderator/admin reaches the act.
 *   3. Validate the body: a known `takedownId` + an ALLOWLISTED `action` (uphold | reject | revert).
 *
 * Body: `{ takedownId: string, action: 'uphold' | 'reject' | 'revert' }`.
 * Response: `{ ok, outcome }`.
 */
import { isSameOrigin, jsonResponse } from '../../lib/same-origin';
import { requireRole, MODERATION_ROLES } from '../../lib/roles';
import { isModerationAction, moderateTakedown } from '../../lib/moderation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }

  // Role gate — anon / viewer / uploader ⇒ 403. A non-moderator can NEVER mutate a takedown.
  const principal = await requireRole(MODERATION_ROLES);
  if (!principal) {
    return jsonResponse({ ok: false, error: 'Moderator access required.' }, 403);
  }

  let body: { takedownId?: unknown; action?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }

  const takedownId = typeof body.takedownId === 'string' ? body.takedownId.trim() : '';
  if (!takedownId) {
    return jsonResponse({ ok: false, error: 'A takedown id is required.' }, 400);
  }
  if (!isModerationAction(body.action)) {
    return jsonResponse({ ok: false, error: 'Unknown moderation action.' }, 400);
  }

  const outcome = await moderateTakedown(takedownId, body.action, principal.userId);
  switch (outcome) {
    case 'not-found':
      return jsonResponse({ ok: false, error: 'No such takedown.' }, 404);
    case 'no-item':
      return jsonResponse({ ok: false, error: 'This report has no associated item to darken.' }, 409);
    case 'invalid':
      return jsonResponse({ ok: false, error: 'That action is not valid for this takedown.' }, 409);
    default:
      return jsonResponse({ ok: true, outcome }, 200);
  }
}
