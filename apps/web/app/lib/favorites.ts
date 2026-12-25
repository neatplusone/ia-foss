/**
 * Favorite (star) persistence — SERVER ONLY (imports the Prisma client). Used by the same-origin
 * `/api/favorite` route (writes) and the details page (initial state read). The IA_STATS_FAVORITES
 * toggle gate lives in the callers; this module just does the data work.
 *
 * `Item.favoriteCount` is the denormalized display counter; it is kept in lock-step with the
 * `items.favorite` rows inside ONE `$transaction`, and is only moved when a row is actually
 * inserted/removed (so repeated favorite/unfavorite calls are idempotent and the count never goes
 * negative). Idempotency leans on the `@@unique([userId, itemId])` constraint via
 * `createMany({ skipDuplicates })` / `deleteMany` returning an affected-row count.
 */
import { getPrisma } from '@ia-foss/db';
import type { PrismaClient } from '@ia-foss/db';

export interface FavoriteResult {
  favorited: boolean;
  favorites: number;
}

/** The item's cuid for an IA identifier, or null when no such item exists in this instance. */
export async function resolveItemId(
  identifier: string,
  prisma: PrismaClient = getPrisma(),
): Promise<string | null> {
  const item = await prisma.item.findUnique({ where: { identifier }, select: { id: true } });
  return item?.id ?? null;
}

/**
 * The item's cuid when `viewerId` may add something to it — a favorite, a review, a list entry,
 * a report — else null, the same as for an item that does not exist. Allowed: an active item no
 * moderator made unavailable that is public or unlisted, or a private one of the viewer's own.
 * Removing what someone added earlier still goes by `resolveItemId`, so it keeps working after
 * the item is made private (these were open on private and darkened items).
 */
export async function resolveAddableItemId(
  identifier: string,
  viewerId: string,
  prisma: PrismaClient = getPrisma(),
): Promise<string | null> {
  const item = await prisma.item.findUnique({
    where: { identifier },
    select: { id: true, state: true, visibility: true, darkenedAt: true, createdById: true },
  });
  if (!item || item.state !== 'active' || item.darkenedAt != null) return null;
  if (item.visibility === 'private' && item.createdById !== viewerId) return null;
  return item.id;
}

/**
 * The signed-in user's current favorite state for an item (for the button's initial render).
 * Returns null when the item is unknown to the DB.
 */
export async function getFavoriteState(
  userId: string,
  identifier: string,
  prisma: PrismaClient = getPrisma(),
): Promise<FavoriteResult | null> {
  const item = await prisma.item.findUnique({
    where: { identifier },
    select: { id: true, favoriteCount: true },
  });
  if (!item) return null;
  const row = await prisma.favorite.findUnique({
    where: { userId_itemId: { userId, itemId: item.id } },
    select: { id: true },
  });
  return { favorited: Boolean(row), favorites: item.favoriteCount };
}

/**
 * Add or remove the user's favorite of `identifier`, keeping `Item.favoriteCount` in step.
 * Returns the resulting `{ favorited, favorites }`, or null when the item is unknown (→ caller 404).
 *
 *  - favorite=true  → insert the row if absent (skipDuplicates); bump the count ONLY on a real
 *    insert; a repeat call is a no-op that just reports the current count.
 *  - favorite=false → delete the row if present; decrement the count ONLY when a row was removed,
 *    clamped at 0; a repeat call is a no-op.
 */
export async function setFavorite(
  userId: string,
  identifier: string,
  favorite: boolean,
  prisma: PrismaClient = getPrisma(),
): Promise<FavoriteResult | null> {
  // Adding needs an item the person may see; taking a favorite away works on any item.
  const itemId = favorite
    ? await resolveAddableItemId(identifier, userId, prisma)
    : await resolveItemId(identifier, prisma);
  if (!itemId) return null;

  return prisma.$transaction(async (tx) => {
    if (favorite) {
      const inserted = await tx.favorite.createMany({
        data: [{ userId, itemId }],
        skipDuplicates: true,
      });
      if (inserted.count > 0) {
        const updated = await tx.item.update({
          where: { id: itemId },
          data: { favoriteCount: { increment: 1 } },
          select: { favoriteCount: true },
        });
        return { favorited: true, favorites: updated.favoriteCount };
      }
      const cur = await tx.item.findUnique({
        where: { id: itemId },
        select: { favoriteCount: true },
      });
      return { favorited: true, favorites: cur?.favoriteCount ?? 0 };
    }

    const removed = await tx.favorite.deleteMany({ where: { userId, itemId } });
    if (removed.count > 0) {
      const cur = await tx.item.findUnique({
        where: { id: itemId },
        select: { favoriteCount: true },
      });
      const next = Math.max(0, (cur?.favoriteCount ?? 0) - 1); // never below 0
      const updated = await tx.item.update({
        where: { id: itemId },
        data: { favoriteCount: next },
        select: { favoriteCount: true },
      });
      return { favorited: false, favorites: updated.favoriteCount };
    }
    const cur = await tx.item.findUnique({
      where: { id: itemId },
      select: { favoriteCount: true },
    });
    return { favorited: false, favorites: cur?.favoriteCount ?? 0 };
  });
}
