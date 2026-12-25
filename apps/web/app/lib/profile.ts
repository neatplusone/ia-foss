/**
 * Public user-profile data — SERVER ONLY (imports the Prisma client). The profile page
 * `/details/@{handle}` resolves the handle to a user here, and reads the user's favorite item
 * identifiers for the Favorites tab. Item CONTENT (titles, mediatype, counts) is fetched from the
 * ITEMS engine `/metadata` (see lib/api `fetchItemTiles`), not read out of the DB here — this
 * module only owns the auth-side lookups.
 *
 * PII: only `name`, `username`, `bio`, `createdAt` are ever selected/returned — never `email`.
 * The picture is public like the rest of the profile and is served from `/avatar/{handle}`.
 */
import { getPrisma } from '@ia-foss/db';
import type { PrismaClient } from '@ia-foss/db';
import { normalizeUsername } from './username';

export interface ProfileUser {
  id: string;
  name: string;
  username: string;
  bio: string | null;
  createdAt: Date;
  /** Address of the member's picture (with a version so a new one shows at once), or null. */
  pictureUrl: string | null;
}

/**
 * Where a member's picture is served, or null when they have none. Asks only "is there one?" —
 * the picture itself is not read here, so pages that merely link to it stay light.
 */
export async function pictureUrlFor(
  userId: string,
  username: string | null,
  updatedAt: Date,
  prisma: PrismaClient = getPrisma(),
): Promise<string | null> {
  if (!username) return null;
  const has = await prisma.user.count({ where: { id: userId, image: { startsWith: 'data:image/' } } });
  return has ? `/avatar/${username}?v=${updatedAt.getTime().toString(36)}` : null;
}

/** Resolve an @handle to its user (normalized lookup), or null when none exists. */
export async function getUserByUsername(
  handle: string,
  prisma: PrismaClient = getPrisma(),
): Promise<ProfileUser | null> {
  const username = normalizeUsername(handle);
  if (!username) return null;
  const user = await prisma.user.findUnique({
    where: { username },
    select: { id: true, name: true, username: true, bio: true, createdAt: true, updatedAt: true },
  });
  // `username` is nullable in the schema; a row matched by the unique lookup always has it set,
  // but narrow defensively so the return type is a plain string.
  if (!user || !user.username) return null;
  return {
    id: user.id,
    name: user.name,
    username: user.username,
    bio: user.bio,
    createdAt: user.createdAt,
    pictureUrl: await pictureUrlFor(user.id, user.username, user.updatedAt, prisma),
  };
}

/** The identifiers of a user's most-recent favorites (newest first), bounded by `limit`. */
export async function getFavoriteIdentifiers(
  userId: string,
  limit = 60,
  prisma: PrismaClient = getPrisma(),
): Promise<string[]> {
  const rows = await prisma.favorite.findMany({
    // A profile is a public listing: an item favorited while public and later made unlisted or
    // private, or one a moderator made unavailable, is left out.
    where: { userId, item: { visibility: 'public', state: 'active', darkenedAt: null } },
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: { item: { select: { identifier: true } } },
  });
  return rows.map((r) => r.item.identifier);
}
