/**
 * Sending one of your items to archive.org — SAME-ORIGIN, signed in. The items service checks
 * that the item is yours and public; this route only says who is asking.
 *   GET  /api/items/push?identifier=…           recent sends of that item
 *   POST /api/items/push  { identifier, removeExtra? }   start
 *   POST /api/items/push  { stop: jobId }                 stop
 */
import { getPrisma } from '@ia-foss/db';
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { getSession } from '../../../lib/session';
import { readCapped } from '../../../lib/read-capped';
import { pushCall, sendingEnabled } from '../../../lib/archive-org-account';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

async function me(): Promise<string | Response> {
  if (!sendingEnabled()) return jsonResponse({ ok: false, error: 'This archive does not send items to archive.org.' }, 404);
  const user = (await getSession())?.user;
  if (!user) return jsonResponse({ ok: false, error: 'Log in first.' }, 401);
  return user.id;
}

export async function GET(req: Request): Promise<Response> {
  const userId = await me();
  if (typeof userId !== 'string') return userId;
  const identifier = new URL(req.url).searchParams.get('identifier') ?? '';
  if (!NAME.test(identifier)) return jsonResponse({ ok: false, error: 'No such item.' }, 404);
  return pushCall(userId, 'jobs', { query: { identifier } });
}

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  const userId = await me();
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
  if (typeof body.stop === 'string') {
    if (!/^[a-z0-9]{10,40}$/.test(body.stop)) return jsonResponse({ ok: false, error: 'Nothing is being sent under that name.' }, 404);
    return pushCall(userId, `jobs/${body.stop}/cancel`, { method: 'POST' });
  }
  const identifier = typeof body.identifier === 'string' ? body.identifier : '';
  if (!NAME.test(identifier)) return jsonResponse({ ok: false, error: 'No such item.' }, 404);
  const removeExtra = body.removeExtra === true;
  const res = await pushCall(userId, 'jobs', { method: 'POST', body: { identifier, removeExtra } });
  if (res.ok) {
    await getPrisma()
      .auditLog.create({ data: { actor: userId, action: 'item.push', target: identifier, detail: { removeExtra } } })
      .catch(() => undefined);
  }
  return res;
}
