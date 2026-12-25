/**
 * Send a test email — `POST /api/admin/mail/test`, SAME-ORIGIN, owners and administrators only.
 * Body: `{ to?: string }`; without `to` the message goes to the address of the account asking.
 * Answers `{ ok, message }` in plain words. A few a minute per administrator. Every attempt is
 * written to the activity record (who, to which address, how it went) — never the message, and
 * never any mail setting.
 */
import { getPrisma } from '@ia-foss/db';
import { isSameOrigin, jsonResponse } from '../../../../lib/same-origin';
import { ADMIN_ROLES, requireRole } from '../../../../lib/roles';
import { checkMailAddress, mailConfigured, mayTestMail, sendTestMail } from '../../../../lib/mail';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function answer(body: unknown, status: number): Response {
  const res = jsonResponse(body, status);
  res.headers.set('cache-control', 'no-store');
  return res;
}

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return answer({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const principal = await requireRole(ADMIN_ROLES);
  if (!principal) {
    return answer({ ok: false, error: 'Only administrators and owners can send a test email.' }, 403);
  }
  let body: Record<string, unknown> = {};
  try {
    const text = await req.text();
    if (text.length > 2000) throw new Error('size');
    if (text.trim()) {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
      body = parsed as Record<string, unknown>;
    }
  } catch {
    return answer({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const other = typeof body.to === 'string' ? body.to.trim() : body.to == null ? '' : null;
  if (other === null) return answer({ ok: false, error: 'That does not look like an email address.' }, 400);
  const to = checkMailAddress(other || principal.email);
  if (!to) {
    return answer(
      {
        ok: false,
        error: other
          ? 'That does not look like an email address.'
          : 'Your account has no usable email address. Enter the address to send to.',
      },
      400,
    );
  }
  if (!mailConfigured()) {
    return answer({ ok: false, error: 'Outgoing mail is not set up on this archive, so nothing was sent.' }, 409);
  }
  if (!mayTestMail(principal.userId)) {
    const res = answer({ ok: false, error: 'That is several test emails in a minute. Wait a minute, then try again.' }, 429);
    res.headers.set('retry-after', '60');
    return res;
  }
  const outcome = await sendTestMail(to);
  try {
    await getPrisma().auditLog.create({
      data: {
        actor: principal.userId,
        action: 'mail.test',
        target: to,
        detail: { ok: outcome.ok, ...(outcome.ok ? {} : { problem: outcome.problem }), ownAddress: !other },
      },
    });
  } catch {
    return answer(
      {
        ok: false,
        error: `${outcome.message} This attempt could not be written to the activity record.`,
      },
      500,
    );
  }
  return answer({ ok: outcome.ok, message: outcome.message, to }, 200);
}
