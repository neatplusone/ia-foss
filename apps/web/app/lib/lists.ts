/**
 * User Lists persistence — SERVER ONLY (imports the Prisma client). Used by the same-origin
 * `/api/list` route (writes) and the details/profile pages (reads). The IA_ENABLE_LISTS toggle
 * gate lives in the callers; this module just does the data work.
 *
 * OWNERSHIP IS THE SECURITY INVARIANT HERE. A List is private to one user (`List.userId`), so every
 * mutating call re-reads the list scoped by BOTH `id` AND `userId` before touching its membership —
 * a caller can only ever add to / remove from / read a list they own. We never trust a `listId`
 * supplied by the client as proof of ownership; the session `userId` (from the authenticated route)
 * is the only authority. This mirrors how the rest of the app scopes per-owner reads (profile.ts,
 * owner-items.ts) rather than per-collection.
 *
 * Idempotency of "add" leans on `ListItem`'s `@@unique([listId, itemId])` via
 * `createMany({ skipDuplicates })` returning an affected-row count — the exact pattern `favorites.ts`
 * uses for the star. Item identity is the Item cuid, resolved from the IA identifier with the shared
 * `resolveItemId` (same resolution favorites/reviews use), so a List entry points at the same item
 * row the rest of the engine addresses. Unlike Favorite/Review there is no denormalized counter: a
 * List's item count is read per-owner on demand (the shared item page never shows it), so there is no
 * hot-path count to keep in lock-step.
 */
import { getPrisma } from '@ia-foss/db';
import type { PrismaClient } from '@ia-foss/db';
import { resolveAddableItemId, resolveItemId } from './favorites';

/** Upper bounds validated in the route before a write (archive.org list fields are short). */
export const LIST_TITLE_MAX = 150;
export const LIST_DESCRIPTION_MAX = 2000;

/** A list shaped for display: identity, optional description, and its current item count. */
export interface ListSummary {
  id: string;
  title: string;
  description: string | null;
  itemCount: number;
}

/** One row of the "Add to list" popover: a user's list plus whether THIS item is already in it. */
export interface ListMembership {
  id: string;
  title: string;
  /** True when the current item is a member of this list (drives the checkbox's checked state). */
  inList: boolean;
}

/** A fully-read list the owner may view: identity + its member identifiers (newest first). */
export interface ListWithItems {
  id: string;
  title: string;
  description: string | null;
  /** IA identifiers of the member items, newest-added first (for `fetchItemTiles`). */
  identifiers: string[];
}

/**
 * The user's own lists (newest-updated first) with item counts, for the profile "Lists" tab and the
 * popover. Scoped by `userId`, so it only ever returns the caller's own private lists.
 */
export async function getUserLists(
  userId: string,
  prisma: PrismaClient = getPrisma(),
): Promise<ListSummary[]> {
  const rows = await prisma.list.findMany({
    where: { userId },
    orderBy: { updatedAt: 'desc' },
    select: {
      id: true,
      title: true,
      description: true,
      _count: { select: { items: true } },
    },
  });
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    description: r.description,
    itemCount: r._count.items,
  }));
}

/**
 * The user's lists annotated with whether `identifier` is already a member (for the button's initial
 * render). When the identifier is unknown to this instance, every list is simply "not a member"
 * (the add would 404) — the lists themselves still come back so the popover can render + create.
 */
export async function getListMembershipForItem(
  userId: string,
  identifier: string,
  prisma: PrismaClient = getPrisma(),
): Promise<ListMembership[]> {
  // Read the user's lists and (if the item exists) the subset that already contain it, scoped by
  // userId on BOTH queries so a membership flag can never leak another user's list state.
  const itemId = await resolveItemId(identifier, prisma);
  const lists = await prisma.list.findMany({
    where: { userId },
    orderBy: { updatedAt: 'desc' },
    select: { id: true, title: true },
  });
  if (!itemId || lists.length === 0) {
    return lists.map((l) => ({ id: l.id, title: l.title, inList: false }));
  }
  const memberships = await prisma.listItem.findMany({
    where: { itemId, list: { userId } },
    select: { listId: true },
  });
  const memberOf = new Set(memberships.map((m) => m.listId));
  return lists.map((l) => ({ id: l.id, title: l.title, inList: memberOf.has(l.id) }));
}

/**
 * A single list the caller owns, with its member identifiers (newest-added first), or null when the
 * list does not exist OR is not owned by `userId`. The `{ id, userId }` scope is the ownership guard
 * — a non-owner (or a guessed id) gets null, never another user's private list.
 */
export async function getListWithItems(
  userId: string,
  listId: string,
  prisma: PrismaClient = getPrisma(),
): Promise<ListWithItems | null> {
  const list = await prisma.list.findFirst({
    where: { id: listId, userId },
    select: {
      id: true,
      title: true,
      description: true,
      items: {
        orderBy: { createdAt: 'desc' },
        select: { item: { select: { identifier: true } } },
      },
    },
  });
  if (!list) return null;
  return {
    id: list.id,
    title: list.title,
    description: list.description,
    identifiers: list.items.map((li) => li.item.identifier),
  };
}

/**
 * Create a new (private) list for the user and return its summary. Title/description are already
 * trimmed + length-validated by the route; `visibility` is left at its `"private"` default (public
 * lists are a future, opt-in feature — see the schema doc).
 */
export async function createList(
  userId: string,
  title: string,
  description: string | null = null,
  prisma: PrismaClient = getPrisma(),
): Promise<ListSummary> {
  const list = await prisma.list.create({
    data: { userId, title, description },
    select: { id: true, title: true, description: true },
  });
  // A freshly created list has no members yet.
  return { id: list.id, title: list.title, description: list.description, itemCount: 0 };
}

export type AddOutcome = 'added' | 'duplicate' | 'no-item' | 'no-list';

/**
 * Add `identifier` to the caller's list `listId`. Returns:
 *  - 'no-list' when the list is not owned by `userId` (or does not exist) — the OWNERSHIP GUARD;
 *  - 'no-item' when the identifier is unknown to this instance (→ caller 404);
 *  - 'duplicate' when the item is already in the list (absorbed by the unique constraint, idempotent);
 *  - 'added'    on a real insert.
 * The list's `updatedAt` is bumped on a real insert so the profile tab / popover order stays "most
 * recently used first". Ownership is checked FIRST so an unknown item never reveals whether a
 * (foreign) list id exists.
 */
export async function addItemToList(
  userId: string,
  listId: string,
  identifier: string,
  prisma: PrismaClient = getPrisma(),
): Promise<AddOutcome> {
  const owned = await prisma.list.findFirst({ where: { id: listId, userId }, select: { id: true } });
  if (!owned) return 'no-list';
  const itemId = await resolveAddableItemId(identifier, userId, prisma);
  if (!itemId) return 'no-item';

  return prisma.$transaction(async (tx) => {
    const inserted = await tx.listItem.createMany({
      data: [{ listId, itemId }],
      skipDuplicates: true, // the @@unique([listId,itemId]) makes a repeat add a no-op
    });
    if (inserted.count === 0) return 'duplicate';
    // Touch the list so "most recently used" ordering reflects the add.
    await tx.list.update({ where: { id: listId }, data: { updatedAt: new Date() } });
    return 'added';
  });
}

export type RemoveOutcome = 'removed' | 'none' | 'no-item' | 'no-list';

/**
 * Remove `identifier` from the caller's list `listId`. Same ownership-first guard as `addItemToList`:
 * 'no-list' when the list is not the caller's, 'no-item' for an unknown identifier, 'none' when the
 * item was not in the list (idempotent no-op), 'removed' on a real delete.
 */
export async function removeItemFromList(
  userId: string,
  listId: string,
  identifier: string,
  prisma: PrismaClient = getPrisma(),
): Promise<RemoveOutcome> {
  const owned = await prisma.list.findFirst({ where: { id: listId, userId }, select: { id: true } });
  if (!owned) return 'no-list';
  const itemId = await resolveItemId(identifier, prisma);
  if (!itemId) return 'no-item';

  return prisma.$transaction(async (tx) => {
    const removed = await tx.listItem.deleteMany({ where: { listId, itemId } });
    if (removed.count === 0) return 'none';
    await tx.list.update({ where: { id: listId }, data: { updatedAt: new Date() } });
    return 'removed';
  });
}
