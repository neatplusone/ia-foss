/**
 * Edit own profile — `POST /api/profile`, SAME-ORIGIN, SERVER-SIDE ONLY.
 *
 * Backs the inline "Edit" form on the owner's profile. `isSameOrigin` CSRF gate FIRST, then a
 * required Better-Auth session (anonymous ⇒ 401). `updateProfile` only ever writes the CALLER's
 * own User row, so there is no target id to tamper with. Fields are trimmed/clamped there.
 *
 * Body: `{ name?: string, bio?: string, username?: string }` (username: the page address; see lib/handle-change.ts). Response: `{ ok }`.
 */
import { getSession } from '../../lib/session';
import { isSameOrigin, jsonResponse } from '../../lib/same-origin';
import { getPrisma } from '@ia-foss/db';
import { updateProfile } from '../../lib/owner-items';
import { setHandle } from '../../lib/handle-change';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }

  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId) {
    return jsonResponse({ ok: false, error: 'You must be signed in.' }, 401);
  }

  let body: { name?: unknown; bio?: unknown; username?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }

  // Choosing or changing the address of the person's page. All the rules (format, reserved and
  // formerly used names, how often) live in lib/handle-change.ts.
  if (typeof body.username === 'string' && body.username.trim()) {
    const result = await setHandle(userId, body.username);
    if (!result.ok) return jsonResponse({ ok: false, error: result.error }, result.status);
  }

  await updateProfile(userId, {
    name: typeof body.name === 'string' ? body.name : undefined,
    bio: typeof body.bio === 'string' ? body.bio : undefined,
  });
  return jsonResponse({ ok: true }, 200);
}
