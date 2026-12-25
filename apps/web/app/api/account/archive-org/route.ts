/**
 * A person's archive.org keys — `POST /api/account/archive-org` `{ access, secret }` saves them
 * (after archive.org confirms them), `DELETE` forgets them. SAME-ORIGIN, signed in, own account.
 * The secret is never returned by any request.
 */
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { getSession } from '../../../lib/session';
import { readCapped } from '../../../lib/read-capped';
import { checkKeyInput, forgetKeys, mayCheckKeys, saveKeys, sendingEnabled, whoHasKeys } from '../../../lib/archive-org-account';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function me(req: Request): Promise<string | Response> {
  if (!isSameOrigin(req)) return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  if (!sendingEnabled()) return jsonResponse({ ok: false, error: 'This archive does not send items to archive.org.' }, 404);
  const user = (await getSession())?.user;
  if (!user) return jsonResponse({ ok: false, error: 'Log in first.' }, 401);
  if (!user.emailVerified) return jsonResponse({ ok: false, error: 'Confirm your email address first.' }, 403);
  return user.id;
}

export async function POST(req: Request): Promise<Response> {
  const userId = await me(req);
  if (typeof userId !== 'string') return userId;
  let body: Record<string, unknown>;
  try {
    const text = await readCapped(req, 2_000);
    if (text === null) return jsonResponse({ ok: false, error: 'That is too long.' }, 413);
    body = JSON.parse(text) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('shape');
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const keys = checkKeyInput(body);
  if (typeof keys === 'string') return jsonResponse({ ok: false, error: keys }, 400);
  if (!mayCheckKeys(userId)) {
    return jsonResponse({ ok: false, error: 'You have tried several times. Wait ten minutes, then try again.' }, 429);
  }
  const who = await whoHasKeys(keys.access, keys.secret);
  if (who === 'refused') {
    return jsonResponse({ ok: false, error: 'archive.org does not accept these keys. Copy both again from archive.org/account/s3.php.' }, 400);
  }
  if (!who) return jsonResponse({ ok: false, error: 'archive.org did not answer, so the keys could not be checked. Nothing was saved. Try again in a moment.' }, 502);
  await saveKeys(userId, keys, who.label);
  return jsonResponse({ ok: true, label: who.label }, 200);
}

export async function DELETE(req: Request): Promise<Response> {
  const userId = await me(req);
  if (typeof userId !== 'string') return userId;
  await forgetKeys(userId);
  return jsonResponse({ ok: true }, 200);
}
