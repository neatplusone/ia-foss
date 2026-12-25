/**
 * Give an account a page address when it has none. SERVER ONLY (the suggestion itself is pure).
 *
 * Every account's own pages (uploads, favorites, lists, collections, web archives) live under its
 * address, `/details/@name`. Rather than ask people to pick one before they can open their own
 * uploads, the first visit picks one from the account's name. It can be changed in Account
 * settings; this first, automatic choice does not count against the "one change every 30 days".
 *
 * Only the NAME is used, never the email address: the address is public.
 */
import { randomInt } from 'node:crypto';
import type { PrismaClient } from '@ia-foss/db';
import { getPrisma } from '@ia-foss/db';
import { setHandle } from './handle-change';
import { USERNAME_MAX, validateUsername } from './username';

/** A well-formed address from a display name: "Ada Lovelace" → "ada_lovelace". */
export function suggestHandle(name: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^[^a-z]+/, '')
    .replace(/_+$/, '')
    .slice(0, USERNAME_MAX - 5); // room for "_1234"
  return validateUsername(base) === null ? base : 'member';
}

/** The account's address, choosing one if it has none. Null only if every attempt was refused. */
export async function ensureHandle(
  userId: string,
  prisma: PrismaClient = getPrisma(),
  pick: () => number = () => randomInt(1000, 10000),
): Promise<string | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { username: true, name: true } });
  if (!user) return null;
  if (user.username) return user.username;
  const base = suggestHandle(user.name ?? '');
  // "member" alone would be an odd thing to hold; it always gets a number.
  const tries = [...(base === 'member' ? [] : [base]), ...Array.from({ length: 6 }, () => `${base}_${pick()}`)];
  for (const wanted of tries) {
    const r = await setHandle(userId, wanted, prisma);
    if (r.ok) return wanted;
    if (r.status !== 409 && r.status !== 400) break; // not "taken": do not keep trying
    const now = await prisma.user.findUnique({ where: { id: userId }, select: { username: true } });
    if (now?.username) return now.username; // set meanwhile by another request
  }
  return null;
}
