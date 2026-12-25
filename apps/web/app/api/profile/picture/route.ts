/**
 * Own profile picture — `POST` (set) and `DELETE` (remove) `/api/profile/picture`. SAME-ORIGIN,
 * signed-in only, and only ever the CALLER's own row (no target id is read from the request).
 *
 * POST body: the raw image bytes. The browser has already cropped and scaled it; the server still
 * enforces the size limit and decides the format from the bytes themselves (see lib/picture).
 */
import { getPrisma } from '@ia-foss/db';
import { getSession } from '../../../lib/session';
import { isSameOrigin, jsonResponse } from '../../../lib/same-origin';
import { MAX_PICTURE_BYTES, sniffPicture, toStoredPicture } from '../../../lib/picture';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function ownerId(req: Request): Promise<string | Response> {
  if (!isSameOrigin(req)) return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  const session = await getSession();
  const id = session?.user?.id;
  return id ?? jsonResponse({ ok: false, error: 'You must be signed in.' }, 401);
}

export async function POST(req: Request): Promise<Response> {
  const id = await ownerId(req);
  if (typeof id !== 'string') return id;

  const tooBig = jsonResponse({ ok: false, error: 'That picture is too large. Try a smaller one.' }, 413);
  // Refuse an oversized upload from its declared length before reading any of it…
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > MAX_PICTURE_BYTES) return tooBig;
  // …and stop reading as soon as the real body passes the limit (the header can be absent or wrong).
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = req.body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_PICTURE_BYTES) {
        await reader.cancel().catch(() => undefined);
        return tooBig;
      }
      chunks.push(value);
    }
  }
  const bytes = Buffer.concat(chunks);
  const type = sniffPicture(bytes);
  if (!type) {
    return jsonResponse({ ok: false, error: 'Choose a JPEG, PNG or WebP picture.' }, 415);
  }
  await getPrisma().user.update({ where: { id }, data: { image: toStoredPicture(type, bytes) } });
  return jsonResponse({ ok: true }, 200);
}

export async function DELETE(req: Request): Promise<Response> {
  const id = await ownerId(req);
  if (typeof id !== 'string') return id;
  await getPrisma().user.update({ where: { id }, data: { image: null } });
  return jsonResponse({ ok: true }, 200);
}
