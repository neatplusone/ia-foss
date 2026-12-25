/**
 * Requests to stop showing saved web pages — `POST /api/removal-request`, SAME-ORIGIN.
 *
 * `{ address, extent, relation, reason, contact? }` from anyone, no account needed: the request is
 * stored for the moderation page and nothing else happens. Limited per visitor and in total.
 * `{ decide: id, decision: 'accepted'|'declined', note? }` from moderators and administrators.
 */
import { isSameOrigin, jsonResponse } from '../../lib/same-origin';
import { MODERATION_ROLES, requireRole } from '../../lib/roles';
import { currentVisitor } from '../../lib/items-fetch';
import { readCapped } from '../../lib/read-capped';
import { getSession } from '../../lib/session';
import { sendPlainMail } from '../../lib/mail';
import { getBranding } from '../../lib/branding';
import { visitorKey } from '../../lib/save-limit';
import {
  checkRemovalInput,
  decideRemovalRequest,
  decisionMail,
  declineAllOpen,
  removalRequestsEnabled,
  submitRemovalRequest,
  visitorMark,
} from '../../lib/removal-requests';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  let body: Record<string, unknown>;
  try {
    const text = await readCapped(req, 20_000);
    if (text === null) return jsonResponse({ ok: false, error: 'That is too long.' }, 413);
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }

  if (typeof body.decide === 'string') {
    const principal = await requireRole(MODERATION_ROLES);
    if (!principal) {
      return jsonResponse({ ok: false, error: 'Only moderators and administrators can do that.' }, 403);
    }
    if (body.decision !== 'accepted' && body.decision !== 'declined') {
      return jsonResponse({ ok: false, error: 'Choose what to do with the request.' }, 400);
    }
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    const done = await decideRemovalRequest(body.decide.slice(0, 64), body.decision, principal.userId, note);
    if (!done) return jsonResponse({ ok: false, error: 'That request was already dealt with.' }, 409);
    // Tell the person who asked, if they left an address and this archive can send mail.
    let told = false;
    if (done.contact) {
      const mail = decisionMail((await getBranding()).siteName, done.address, body.decision);
      told = await sendPlainMail(done.contact, mail.subject, mail.text);
    }
    return jsonResponse({ ok: true, told }, 200);
  }

  if (body.declineAll === true) {
    const principal = await requireRole(MODERATION_ROLES);
    if (!principal) {
      return jsonResponse({ ok: false, error: 'Only moderators and administrators can do that.' }, 403);
    }
    return jsonResponse({ ok: true, declined: await declineAllOpen(principal.userId) }, 200);
  }

  if (!removalRequestsEnabled()) {
    return jsonResponse({ ok: false, error: 'This archive does not take requests through this form.' }, 404);
  }
  // A field people cannot see: filled in only by programs that fill in everything.
  if (typeof body.website === 'string' && body.website.trim() !== '') {
    return jsonResponse({ ok: true }, 200);
  }
  const input = checkRemovalInput(body);
  if (typeof input === 'string') return jsonResponse({ ok: false, error: input }, 400);
  // Someone signed in with a confirmed email address is counted by account, and is not turned
  // away when the queue is full of requests from visitors nobody can identify.
  const user = (await getSession().catch(() => null))?.user;
  const known = user && user.emailVerified ? user.id : null;
  const result = await submitRemovalRequest(
    input,
    visitorMark(known ? `account:${known}` : visitorKey(await currentVisitor())),
    undefined,
    undefined,
    Boolean(known),
  );
  if (!result.ok) return jsonResponse({ ok: false, error: result.error }, result.status);
  return jsonResponse({ ok: true }, 200);
}
