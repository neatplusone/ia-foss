/**
 * Create the first account — `POST /api/setup`, SAME-ORIGIN. `{ code, email, password, name? }`.
 * Works only with the setup code from the settings and only while no account exists.
 */
import { isSameOrigin, jsonResponse } from '../../lib/same-origin';
import { readCapped } from '../../lib/read-capped';
import {
  checkSetupInput,
  codeMatches,
  createFirstOwner,
  hasAccounts,
  noteWrongCode,
  setupCode,
  tooManyWrongCodes,
} from '../../lib/first-setup';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const code = setupCode();
  if (!code) return jsonResponse({ ok: false, error: 'Setting up from the browser is switched off.' }, 404);
  if (await hasAccounts()) {
    return jsonResponse({ ok: false, error: 'This archive is already set up. Log in instead.' }, 409);
  }
  let body: Record<string, unknown>;
  try {
    const text = await readCapped(req, 5_000);
    if (text === null) return jsonResponse({ ok: false, error: 'That is too long.' }, 413);
    body = JSON.parse(text) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('shape');
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  if (tooManyWrongCodes()) {
    return jsonResponse({ ok: false, error: 'Too many wrong codes. Wait ten minutes and try again.' }, 429);
  }
  if (typeof body.code !== 'string' || !codeMatches(body.code.trim(), code)) {
    noteWrongCode();
    return jsonResponse({ ok: false, error: 'That setup code is not right.' }, 403);
  }
  const input = checkSetupInput(body);
  if (typeof input === 'string') return jsonResponse({ ok: false, error: input }, 400);
  const made = await createFirstOwner(input);
  return made
    ? jsonResponse({ ok: true }, 200)
    : jsonResponse({ ok: false, error: 'This archive is already set up. Log in instead.' }, 409);
}
