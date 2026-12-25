/**
 * `GET /api/save/options` — which Save Page Now options this archive offers to the caller.
 * The panel shows only these: an option that would do nothing here (no screenshot service, mail
 * not set up, no account) is not shown at all.
 */
import { getPrisma } from '@ia-foss/db';
import { getSession } from '../../../lib/session';
import { choicesFor, engineOptions } from '../../../lib/save-jobs';
import { startSaveMailer } from '../../../lib/save-mailer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  startSaveMailer();
  const session = await getSession().catch(() => null);
  const userId = session?.user?.id ?? null;
  // From the accounts table, not from the session: a confirmation done a minute ago counts.
  const account = userId
    ? await getPrisma()
        .user.findUnique({ where: { id: userId }, select: { emailVerified: true } })
        .catch(() => null)
    : null;
  const choices = choicesFor(await engineOptions(), {
    signedIn: account !== null,
    emailVerified: account?.emailVerified === true,
  });
  return new Response(JSON.stringify({ ok: true, signedIn: account !== null, choices }), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store' },
  });
}
