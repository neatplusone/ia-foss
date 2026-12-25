/**
 * Review persistence — SERVER ONLY (imports the Prisma client). Used by the same-origin
 * `/api/review` route (writes) and the details page (list + summary read). The IA_ENABLE_REVIEWS
 * toggle gate lives in the callers; this module just does the data work.
 *
 * One review per (user, item): writing again EDITS the existing row (upsert on the
 * `@@unique([userId, itemId])` constraint). `Item.reviewCount` is the denormalized display counter,
 * kept in step with the `items.review` rows inside ONE `$transaction` and moved only when a row is
 * actually inserted or deleted, so repeat writes are idempotent and the count never goes negative.
 */
import { getPrisma } from '@ia-foss/db';
import type { PrismaClient } from '@ia-foss/db';
import { resolveAddableItemId, resolveItemId } from './favorites';

/** A review shaped for display: reviewer identity, stars, text, and a YYYY-MM-DD date. */
export interface ReviewView {
  id: string;
  rating: number;
  title: string;
  body: string;
  /** House date rule: YYYY-MM-DD (UTC). */
  date: string;
  reviewerName: string;
  reviewerUsername: string | null;
  /** True when this review belongs to the current viewer (drives the inline "edit yours" affordance). */
  isOwn: boolean;
}

export interface ReviewSummary {
  count: number;
  /** Mean rating to one decimal; 0 when there are no reviews. */
  average: number;
}

export const RATING_MIN = 1;
export const RATING_MAX = 5;
export const TITLE_MAX = 200;
export const BODY_MAX = 5000;

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Reviews for an item, newest first. `viewerUserId` marks which (if any) is the viewer's own. */
export async function listReviews(
  identifier: string,
  viewerUserId: string | null = null,
  prisma: PrismaClient = getPrisma(),
): Promise<ReviewView[]> {
  const itemId = await resolveItemId(identifier, prisma);
  if (!itemId) return [];
  const rows = await prisma.review.findMany({
    where: { itemId },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      rating: true,
      title: true,
      body: true,
      createdAt: true,
      userId: true,
      user: { select: { name: true, username: true } },
    },
  });
  return rows.map((r) => ({
    id: r.id,
    rating: r.rating,
    title: r.title,
    body: r.body,
    date: isoDate(r.createdAt),
    reviewerName: r.user.name,
    reviewerUsername: r.user.username,
    isOwn: viewerUserId != null && r.userId === viewerUserId,
  }));
}

/** Count + mean rating for an item (the header "N Reviews" + average stars). */
export async function getReviewSummary(
  identifier: string,
  prisma: PrismaClient = getPrisma(),
): Promise<ReviewSummary> {
  const itemId = await resolveItemId(identifier, prisma);
  if (!itemId) return { count: 0, average: 0 };
  // Rating is optional (0 = unrated), so the review count spans every review but the average is
  // taken only over reviews that carry a star rating (rating > 0) — an unrated review must not drag
  // the mean toward zero.
  const [count, rated] = await Promise.all([
    prisma.review.count({ where: { itemId } }),
    prisma.review.aggregate({
      where: { itemId, rating: { gt: 0 } },
      _count: { _all: true },
      _avg: { rating: true },
    }),
  ]);
  const average = rated._count._all > 0 ? Math.round((rated._avg.rating ?? 0) * 10) / 10 : 0;
  return { count, average };
}

/** The viewer's own review for an item (to pre-fill the edit form), or null. */
export async function getUserReview(
  userId: string,
  identifier: string,
  prisma: PrismaClient = getPrisma(),
): Promise<{ rating: number; title: string; body: string } | null> {
  const itemId = await resolveItemId(identifier, prisma);
  if (!itemId) return null;
  const row = await prisma.review.findUnique({
    where: { userId_itemId: { userId, itemId } },
    select: { rating: true, title: true, body: true },
  });
  return row ?? null;
}

export type UpsertOutcome = 'created' | 'updated' | 'no-item';

/**
 * Create or edit the user's review of `identifier`, keeping `Item.reviewCount` in step (bumped
 * only on a first-time insert). Returns 'no-item' when the identifier is unknown (→ caller 404).
 */
export async function upsertReview(
  input: { userId: string; identifier: string; rating: number; title: string; body: string },
  prisma: PrismaClient = getPrisma(),
): Promise<UpsertOutcome> {
  const { userId, identifier, rating, title, body } = input;
  const itemId = await resolveAddableItemId(input.identifier, input.userId, prisma);
  if (!itemId) return 'no-item';

  return prisma.$transaction(async (tx) => {
    const existing = await tx.review.findUnique({
      where: { userId_itemId: { userId, itemId } },
      select: { id: true },
    });
    await tx.review.upsert({
      where: { userId_itemId: { userId, itemId } },
      create: { userId, itemId, rating, title, body },
      update: { rating, title, body },
    });
    if (!existing) {
      await tx.item.update({ where: { id: itemId }, data: { reviewCount: { increment: 1 } } });
      return 'created';
    }
    return 'updated';
  });
}

export type DeleteOutcome = 'deleted' | 'none' | 'no-item';

/** Remove the user's own review, decrementing `Item.reviewCount` (clamped at 0). */
export async function deleteReview(
  userId: string,
  identifier: string,
  prisma: PrismaClient = getPrisma(),
): Promise<DeleteOutcome> {
  const itemId = await resolveItemId(identifier, prisma);
  if (!itemId) return 'no-item';
  return prisma.$transaction(async (tx) => {
    const removed = await tx.review.deleteMany({ where: { userId, itemId } });
    if (removed.count === 0) return 'none';
    const cur = await tx.item.findUnique({ where: { id: itemId }, select: { reviewCount: true } });
    const next = Math.max(0, (cur?.reviewCount ?? 0) - 1);
    await tx.item.update({ where: { id: itemId }, data: { reviewCount: next } });
    return 'deleted';
  });
}

/** One of a user's reviews, with the item it was written about — for the profile Reviews tab. */
export interface UserReviewView {
  id: string;
  rating: number;
  title: string;
  body: string;
  /** House date rule: YYYY-MM-DD (UTC). */
  date: string;
  identifier: string;
}

/**
 * Reviews a user has written, newest first — ONLY those on items anyone may see (public, active, not
 * darkened), so a profile never reveals the existence of a private or withdrawn item through a review
 * of it. Capped: a profile tab is a recent-activity view, not an export.
 */
export async function listReviewsByUser(
  userId: string,
  limit = 100,
  prisma: PrismaClient = getPrisma(),
): Promise<UserReviewView[]> {
  const rows = await prisma.review.findMany({
    where: { userId, item: { visibility: 'public', state: 'active', darkenedAt: null } },
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: {
      id: true,
      rating: true,
      title: true,
      body: true,
      createdAt: true,
      item: { select: { identifier: true } },
    },
  });
  return rows.map((r) => ({
    id: r.id,
    rating: r.rating,
    title: r.title,
    body: r.body,
    date: isoDate(r.createdAt),
    identifier: r.item.identifier,
  }));
}
