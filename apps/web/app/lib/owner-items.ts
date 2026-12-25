/**
 * Owner self-service data ops — SERVER ONLY. Used by the same-origin, session-gated routes
 * `/api/items/withdraw` and `/api/profile`. "Withdraw" is a REVERSIBLE removal: it flips an item's
 * visibility public → private so it drops out of public uploads/search, without deleting anything —
 * the owner still owns it and can re-publish. Only items the caller actually owns are touched.
 */
import { isAdminRole, isStaffRole } from '@ia-foss/core';
import { getPrisma, type Db } from '@ia-foss/db';
import { MEDIATYPE_ACTION, STAFF_VISIBILITY_ACTION } from './owner-manage';

/** Withdraw (make private) the caller's own currently-public items. Returns how many changed. */
export async function withdrawItems(
  userId: string,
  identifiers: string[],
  prisma: Db = getPrisma(),
): Promise<number> {
  const ids = identifiers.map((s) => s.trim()).filter(Boolean).slice(0, 500);
  if (ids.length === 0) return 0;
  const res = await prisma.item.updateMany({
    // Never an item a moderator made unavailable: its state is the moderator's, not the uploader's.
    where: { identifier: { in: ids }, createdById: userId, visibility: 'public', darkenedAt: null },
    data: { visibility: 'private' },
  });
  return res.count;
}

/**
 * Re-publish (make public) the caller's own withdrawn items — the exact inverse of `withdrawItems`.
 * Flips visibility private → public, scoped to items the caller OWNS. The `darkenedAt: null` guard is
 * a hard moderation boundary: a moderator-darkened item (HTTP 451) must NEVER be un-hidden by its
 * owner publishing it, so a darkened row can never match here even when it is also private. Unlisted
 * and draft items are deliberately left untouched — this only restores withdrawn items. Returns how
 * many changed.
 */
export async function publishItems(
  userId: string,
  identifiers: string[],
  prisma: Db = getPrisma(),
): Promise<number> {
  const ids = identifiers.map((s) => s.trim()).filter(Boolean).slice(0, 500);
  if (ids.length === 0) return 0;
  const res = await prisma.item.updateMany({
    where: {
      identifier: { in: ids },
      createdById: userId,
      visibility: 'private',
      state: 'active',
      darkenedAt: null,
    },
    data: { visibility: 'public' },
  });
  return res.count;
}

/**
 * The same two switches, made by STAFF on items that are NOT theirs. Returns how many changed.
 *
 *   - make private (withdraw): owners, administrators and moderators;
 *   - make public again: owners and administrators only — putting someone's private upload in
 *     front of everyone is a bigger step than taking one down — and never a darkened item.
 *
 * The role is read from the database inside the transaction. Every item changed gets an audit
 * record naming the staff member, written with the change or not at all.
 */
export async function staffSetVisibility(
  actorId: string,
  identifiers: string[],
  to: 'private' | 'public',
  prisma: Db = getPrisma(),
): Promise<number> {
  const ids = identifiers.map((s) => s.trim()).filter(Boolean).slice(0, 500);
  if (ids.length === 0) return 0;
  return prisma.$transaction(async (tx) => {
    const actor = await tx.user.findUnique({ where: { id: actorId }, select: { role: true, email: true } });
    if (!actor || !(to === 'public' ? isAdminRole(actor.role) : isStaffRole(actor.role))) return 0;
    const from = to === 'private' ? 'public' : 'private';
    const others = { OR: [{ createdById: null }, { createdById: { not: actorId } }] };
    const where =
      to === 'private'
        ? { identifier: { in: ids }, visibility: 'public' as const, darkenedAt: null, ...others }
        : { identifier: { in: ids }, visibility: 'private' as const, state: 'active' as const, darkenedAt: null, ...others };
    const rows = await tx.item.findMany({ where, select: { id: true, identifier: true, createdById: true } });
    if (rows.length === 0) return 0;
    // The state is checked again in the write, so a change made in between is not overwritten.
    const done = await tx.item.updateMany({ where: { ...where, id: { in: rows.map((r) => r.id) } }, data: { visibility: to } });
    if (done.count !== rows.length) throw new Error('items changed while their visibility was being set');
    await tx.auditLog.createMany({
      data: rows.map((r) => ({
        actor: actorId,
        action: STAFF_VISIBILITY_ACTION,
        target: r.identifier,
        detail: { from, to, by: actor.email, role: actor.role, uploader: r.createdById },
      })),
    });
    return rows.length;
  });
}

export type ItemVisibility = 'public' | 'unlisted' | 'private';

/** How far each visibility shows an item: private < unlisted < public. */
const OPENNESS: Record<ItemVisibility, number> = { private: 0, unlisted: 1, public: 2 };

export type SetVisibilityResult =
  | { ok: true; from: ItemVisibility; to: ItemVisibility; changed: boolean }
  | { ok: false; status: 403 | 404 | 409 | 451; error: string };

/**
 * Set one item's visibility to any of the three, from the item's Manage page.
 *
 *   - the uploader: any of them, on their own item;
 *   - staff, on someone else's: owners, administrators and moderators may make it LESS visible
 *     (public → unlisted → private); making it MORE visible is for owners and administrators only,
 *     as with `staffSetVisibility`;
 *   - never an item a moderator made unavailable, nor one that is not active (being made, removed).
 *
 * Someone else's item and one that does not exist read the same. The item row is read under a lock
 * and written with the visibility it was read with, so two changes at once cannot cross. A change
 * made by staff gets an audit record naming them, written with the change or not at all.
 */
export async function setItemVisibility(
  actorId: string,
  identifier: string,
  to: ItemVisibility,
  prisma: Db = getPrisma(),
): Promise<SetVisibilityResult> {
  return prisma.$transaction(async (tx) => {
    // Lock the row first, then read it: what is decided below is what gets written.
    await tx.$queryRaw`SELECT id FROM items.item WHERE identifier = ${identifier} FOR UPDATE`;
    const item = await tx.item.findUnique({
      where: { identifier },
      select: { id: true, visibility: true, state: true, darkenedAt: true, createdById: true },
    });
    const own = item !== null && item.createdById === actorId;
    let actor: { role: string | null; email: string } | null = null;
    if (item && !own) {
      actor = await tx.user.findUnique({ where: { id: actorId }, select: { role: true, email: true } });
    }
    if (!item || (!own && !(actor && isStaffRole(actor.role)))) {
      return { ok: false, status: 404, error: 'Item not found.' };
    }
    if (item.darkenedAt !== null) {
      return { ok: false, status: 451, error: 'This item has been made unavailable by a moderator; its visibility cannot be changed.' };
    }
    if (item.state !== 'active') {
      return { ok: false, status: 409, error: 'This item is not ready; its visibility cannot be changed now.' };
    }
    const from = item.visibility as ItemVisibility;
    if (from === to) return { ok: true, from, to, changed: false };
    if (!own && OPENNESS[to] > OPENNESS[from] && !isAdminRole(actor!.role)) {
      return { ok: false, status: 403, error: 'Only the uploader, an owner or an administrator can make this item more visible.' };
    }
    const done = await tx.item.updateMany({
      where: { id: item.id, visibility: from, darkenedAt: null },
      data: { visibility: to },
    });
    if (done.count !== 1) throw new Error('the item changed while its visibility was being set');
    if (!own) {
      await tx.auditLog.create({
        data: {
          actor: actorId,
          action: STAFF_VISIBILITY_ACTION,
          target: identifier,
          detail: { from, to, by: actor!.email, role: actor!.role, uploader: item.createdById },
        },
      });
    }
    return { ok: true, from, to, changed: true };
  });
}

/** Update the caller's own profile name / bio. Empty object is a no-op. */
export async function updateProfile(
  userId: string,
  data: { name?: string; bio?: string },
  prisma: Db = getPrisma(),
): Promise<void> {
  const patch: { name?: string; bio?: string } = {};
  if (typeof data.name === 'string') {
    const name = data.name.trim().slice(0, 120);
    if (name) patch.name = name;
  }
  if (typeof data.bio === 'string') patch.bio = data.bio.trim().slice(0, 1000);
  if (Object.keys(patch).length === 0) return;
  await prisma.user.update({ where: { id: userId }, data: patch });
}

/** The kinds an item can be filed as from its Manage page (a collection is made as one, and stays one). */
export const CHOOSABLE_MEDIATYPES = ['texts', 'movies', 'audio', 'image', 'software', 'data'] as const;
export type ChoosableMediatype = (typeof CHOOSABLE_MEDIATYPES)[number];

export type SetMediatypeResult =
  | { ok: true; from: string; to: ChoosableMediatype; changed: boolean }
  | { ok: false; status: 404 | 409 | 451; error: string };

/**
 * File an item as another kind (texts, video, audio…), from its Manage page: the uploader on their
 * own item, or staff on anyone's. Never a collection, nor an item a moderator made unavailable or
 * one that is not active. Choosing a kind, even the one it has, stops the archive guessing it from
 * the files from then on. Every change is recorded in the item's history, with who made it.
 */
export async function setItemMediatype(
  actorId: string,
  identifier: string,
  to: ChoosableMediatype,
  prisma: Db = getPrisma(),
): Promise<SetMediatypeResult> {
  return prisma.$transaction(async (tx) => {
    // The same item-row lock the items service takes for file changes, so a guess made from an
    // upload cannot land on top of this choice.
    await tx.$queryRaw`SELECT id FROM items.item WHERE identifier = ${identifier} FOR UPDATE`;
    const item = await tx.item.findUnique({
      where: { identifier },
      select: { id: true, mediatype: true, mediatypeGuessed: true, state: true, darkenedAt: true, createdById: true },
    });
    const own = item !== null && item.createdById === actorId;
    let actor: { role: string | null; email: string } | null = null;
    if (item && !own) {
      actor = await tx.user.findUnique({ where: { id: actorId }, select: { role: true, email: true } });
    }
    if (!item || (!own && !(actor && isStaffRole(actor.role)))) {
      return { ok: false, status: 404, error: 'Item not found.' };
    }
    if (item.darkenedAt !== null) {
      return { ok: false, status: 451, error: 'This item has been made unavailable by a moderator; it cannot be changed.' };
    }
    if (item.state !== 'active') {
      return { ok: false, status: 409, error: 'This item is not ready; its media type cannot be changed now.' };
    }
    if (item.mediatype === 'collection') {
      return { ok: false, status: 409, error: 'A collection stays a collection.' };
    }
    const from = item.mediatype as string;
    if (from === to && !item.mediatypeGuessed) return { ok: true, from, to, changed: false };
    await tx.item.update({ where: { id: item.id }, data: { mediatype: to, mediatypeGuessed: false } });
    if (from !== to) {
      await tx.auditLog.create({
        data: {
          actor: actorId,
          action: MEDIATYPE_ACTION,
          target: identifier,
          detail: own ? { from, to } : { from, to, by: actor!.email, role: actor!.role, uploader: item.createdById, staff: true },
        },
      });
    }
    return { ok: true, from, to, changed: from !== to };
  });
}
