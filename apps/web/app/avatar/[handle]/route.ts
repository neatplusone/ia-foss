/**
 * `GET /avatar/{handle}` — a member's profile picture, or 404 when they have none.
 *
 * The stored value is re-checked on the way out (lib/picture `parseStoredPicture`): only real
 * JPEG/PNG/WebP bytes are ever sent, with the type taken from the bytes, sniffing switched off and
 * a policy that lets the response do nothing but be shown as an image. Public like the profile it
 * belongs to; no cookies are read.
 */
import { getPrisma } from '@ia-foss/db';
import { normalizeUsername, USERNAME_PATTERN } from '../../lib/username';
import { parseStoredPicture } from '../../lib/picture';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const none = () => new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });

export async function GET(_req: Request, ctx: { params: Promise<{ handle: string }> }): Promise<Response> {
  const username = normalizeUsername((await ctx.params).handle);
  // Shape only (length + characters): a seeded account may hold a name that is reserved for others.
  if (!USERNAME_PATTERN.test(username)) return none();
  // Only a row that holds one of our pictures is read at all, so a visitor cannot make the
  // server load some other, larger value by asking for it.
  const row = await getPrisma()
    .user.findFirst({ where: { username, image: { startsWith: 'data:image/' } }, select: { image: true } })
    .catch(() => null);
  const picture = parseStoredPicture(row?.image);
  if (!picture) return none();
  return new Response(new Uint8Array(picture.bytes), {
    status: 200,
    headers: {
      'content-type': picture.type,
      'content-length': String(picture.bytes.length),
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'content-disposition': 'inline; filename="picture"',
      // The page adds a version to the address whenever the picture changes, so this can be kept.
      'cache-control': 'public, max-age=86400',
    },
  });
}
