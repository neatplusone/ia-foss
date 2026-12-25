import { Prisma, type PrismaClient } from '@ia-foss/db';
import { fitsStorageQuota, isAdminRole, isStaffRole } from '@ia-foss/core';
import { lockQuotaRow, ownerCommittedStorage, lockCollectionMembers } from './prisma.js';
import { isCommunityCollection } from '../native/collections.js';

/**
 * Two things the people running the archive do to many items at once:
 *
 *   - MOVE items to another account (`transferItems`): the account an item belongs to is
 *     `item.createdById`, and with it moves the storage counted against an account.
 *   - PUT items INTO, or take them out of, a collection (`changeCollection`): membership is the
 *     item's multivalued `collection` metadata (CONTRACT §6.1). Who uploaded the item is unchanged.
 *
 * Both write their audit records in the same transaction as the change.
 *
 * A COLLECTION moves like any other item. With it moves who decides what goes into it: only the
 * account a collection belongs to (and staff) may add items to it (native/collections.ts). Items
 * already in it stay. The community collections are the exception: they are open to everyone only
 * while they belong to nobody, so one that belongs to nobody is never given to an account.
 *
 * WHAT A MOVE CHANGES: `item.createdById`, and `quota.storageBytes` of every account involved
 * (recomputed from that account's items). Nothing else: imports and sends keep who asked for them,
 * favourites, reviews, lists, counters and earlier audit records stay as they are, and
 * `quota.reservedBytes` / `monthlyUsage` are left as each account's own history.
 *
 * LOCKS, always in this order, so a move cannot deadlock with an upload, a delete or another move:
 *   1. the two "is something being imported / sent" locks (the same ones admission of those jobs
 *      takes), so a job cannot start for an item while it is being moved;
 *   2. the item rows, in id order;
 *   3. the quota rows, in account-id order (uploads take item row → quota row too).
 * Ownership and sizes are read again under those locks. One request is all or nothing.
 */

export const MAX_BULK_ITEMS = 200;

export interface Refusal {
  identifier: string;
  reason: string;
}

export interface TransferInput {
  actorId: string;
  toUserId: string;
  /** What the administrator selected, with the account each item belonged to when they looked. */
  items: Array<{ identifier: string; ownerId: string | null }>;
  /** Storage limit per account in bytes (0 = none). */
  cap: number;
}

export type TransferResult =
  | { ok: true; moved: number; bytes: bigint; to: { id: string; name: string; email: string } }
  | { ok: false; status: number; error: string; refused: Refusal[] };

const UPLOADING_ROLES = new Set(['owner', 'admin', 'moderator', 'uploader']);

interface LockedItem {
  id: string;
  identifier: string;
  createdById: string | null;
  itemSize: bigint;
  mediatype: string;
  darkenedAt: Date | null;
}

const no = (status: number, error: string, refused: Refusal[] = []): TransferResult => ({
  ok: false, status, error, refused,
});

export async function transferItems(prisma: PrismaClient, input: TransferInput): Promise<TransferResult> {
  const wanted = new Map(input.items.map((i) => [i.identifier, i.ownerId]));
  if (wanted.size === 0) return no(400, 'Choose at least one item.');
  if (wanted.size > MAX_BULK_ITEMS) {
    return no(400, `Choose at most ${MAX_BULK_ITEMS} items at a time.`);
  }
  return prisma.$transaction(
    async (tx) => {
      const actor = await tx.user.findUnique({ where: { id: input.actorId }, select: { id: true, role: true, email: true } });
      if (!actor || !isAdminRole(actor.role)) {
        return no(403, 'Only administrators and owners can move items to another account.');
      }
      const target = await tx.user.findUnique({
        where: { id: input.toUserId },
        select: { id: true, name: true, email: true, role: true, emailVerified: true },
      });
      if (!target) return no(404, 'That account does not exist any more.');
      if (!target.emailVerified || !UPLOADING_ROLES.has(target.role)) {
        return no(
          409,
          `${target.email} cannot upload yet${target.emailVerified ? '' : ', because its email address has not been verified'}. Items can only be moved to an account that can upload.`,
        );
      }

      // 1. Nothing may start being imported or sent while we look and move.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'item-import-admission'}, 0))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'item-push-admission'}, 0))`;

      // 2. The item rows, in id order.
      const identifiers = [...wanted.keys()];
      const rows = await tx.$queryRaw<LockedItem[]>(Prisma.sql`
        SELECT "id", "identifier", "createdById", "itemSize", "mediatype"::text AS "mediatype", "darkenedAt"
          FROM "items"."item"
         WHERE "identifier" IN (${Prisma.join(identifiers)})
         ORDER BY "id"
           FOR UPDATE
      `);
      const found = new Map(rows.map((r) => [r.identifier, r]));
      const [importing, sending] = await Promise.all([
        tx.itemImportJob.findMany({
          where: { identifier: { in: identifiers }, status: { in: ['queued', 'running'] } },
          select: { identifier: true },
        }),
        tx.itemPushJob.findMany({
          where: { identifier: { in: identifiers }, status: { in: ['queued', 'running'] } },
          select: { identifier: true },
        }),
      ]);
      const busyImport = new Set(importing.map((j) => j.identifier));
      const busySend = new Set(sending.map((j) => j.identifier));

      const refused: Refusal[] = [];
      for (const [identifier, expectedOwner] of wanted) {
        const row = found.get(identifier);
        const refuse = (reason: string) => refused.push({ identifier, reason });
        if (!row) refuse('This item does not exist any more.');
        // Frozen while a moderator's decision stands, ownership included.
        else if (row.darkenedAt != null) refuse('A moderator made this item unavailable. It cannot change hands while that is in effect.');
        else if (row.mediatype === 'collection' && row.createdById == null && isCommunityCollection(identifier)) {
          // Everyone may add to a community collection only while it belongs to no account.
          refuse('This is one of the community collections everyone can add to. It has to stay without an account for that to keep working.');
        } else if ((row.createdById ?? null) !== (expectedOwner ?? null)) {
          refuse('This item changed hands since the page was loaded. Reload the page and choose again.');
        } else if (row.createdById === target.id) refuse(`This item already belongs to ${target.email}.`);
        else if (busyImport.has(identifier)) refuse('This item is being imported right now. Wait until that has finished.');
        else if (busySend.has(identifier)) refuse('This item is being sent to archive.org right now. Wait until that has finished.');
      }
      if (refused.length > 0) {
        return no(
          409,
          refused.length === wanted.size && wanted.size === 1
            ? refused[0]!.reason
            : `Nothing was moved, because ${refused.length === 1 ? 'one item' : `${refused.length} items`} could not be.`,
          refused,
        );
      }

      // 3. The quota rows of everyone involved, in account-id order.
      const accounts = [...new Set([target.id, ...rows.map((r) => r.createdById).filter((x): x is string => x != null)])].sort();
      const quota = new Map<string, { storageBytes: bigint; reservedBytes: bigint }>();
      for (const id of accounts) quota.set(id, await lockQuotaRow(tx, id));

      const bytes = rows.reduce((sum, r) => sum + r.itemSize, 0n);
      const targetNow = await ownerCommittedStorage(tx, target.id);
      // Uploads the target has under way count too: they were promised that room.
      if (
        !fitsStorageQuota({
          cap: input.cap,
          committedBytes: targetNow,
          reservedBytes: quota.get(target.id)!.reservedBytes,
          charge: bytes,
        })
      ) {
        return no(
          409,
          `Nothing was moved: ${target.email} does not have enough room left under the upload limit for these items.`,
        );
      }

      // Not through the model: `updatedAt` says when an item's content last changed, and it did not.
      await tx.$executeRaw(Prisma.sql`
        UPDATE "items"."item" SET "createdById" = ${target.id}
         WHERE "id" IN (${Prisma.join(rows.map((r) => r.id))})
      `);
      for (const id of accounts) {
        const total = await ownerCommittedStorage(tx, id);
        await tx.quota.update({ where: { userId: id }, data: { storageBytes: total } });
      }

      const fromIds = [...new Set(rows.map((r) => r.createdById).filter((x): x is string => x != null))];
      const fromPeople = new Map(
        (await tx.user.findMany({ where: { id: { in: fromIds } }, select: { id: true, email: true } })).map((u) => [u.id, u.email]),
      );
      await tx.auditLog.createMany({
        data: rows.map((r) => ({
          actor: actor.id,
          action: 'item.transfer',
          target: r.identifier,
          detail: {
            from: r.createdById,
            fromEmail: r.createdById ? (fromPeople.get(r.createdById) ?? null) : null,
            to: target.id,
            toEmail: target.email,
            by: actor.email,
            bytes: r.itemSize.toString(),
            together: rows.length,
          },
        })),
      });
      return { ok: true, moved: rows.length, bytes, to: { id: target.id, name: target.name, email: target.email } };
    },
    { maxWait: 10_000, timeout: 60_000 },
  );
}

export interface CollectionChangeInput {
  actorId: string;
  collection: string;
  action: 'add' | 'remove';
  identifiers: string[];
}

export type CollectionChangeResult =
  | {
      ok: true;
      /** Items that were changed. */
      changed: number;
      /** Items that needed no change (already in it / were not in it). */
      unchanged: number;
      refused: Refusal[];
      collection: { identifier: string; title: string };
    }
  | { ok: false; status: number; error: string };

/**
 * Put items into a collection, or take them out. Staff only (the existing rule: staff may put any
 * item into any collection — native/collections.ts). Each item is its own small transaction under
 * its row lock, so one item that cannot be changed does not hold back the others; the answer says
 * which were refused and why. Doing it twice changes nothing the second time.
 */
export async function changeCollection(
  prisma: PrismaClient,
  input: CollectionChangeInput,
): Promise<CollectionChangeResult> {
  const identifiers = [...new Set(input.identifiers)];
  if (identifiers.length === 0) return { ok: false, status: 400, error: 'Choose at least one item.' };
  if (identifiers.length > MAX_BULK_ITEMS) {
    return { ok: false, status: 400, error: `Choose at most ${MAX_BULK_ITEMS} items at a time.` };
  }
  const actor = await prisma.user.findUnique({ where: { id: input.actorId }, select: { id: true, role: true, email: true } });
  if (!actor || !isStaffRole(actor.role)) {
    return { ok: false, status: 403, error: 'Only the people who run this archive can do this.' };
  }
  const target = await prisma.item.findUnique({
    where: { identifier: input.collection },
    select: {
      identifier: true, mediatype: true, state: true, darkenedAt: true,
      metadata: { where: { key: 'title' }, orderBy: { idx: 'asc' }, take: 1, select: { value: true } },
    },
  });
  // Taking items out of a collection that has since gone must still be possible.
  if (input.action === 'add') {
    if (!target) return { ok: false, status: 404, error: 'There is no collection with that name.' };
    if (target.mediatype !== 'collection') return { ok: false, status: 409, error: 'That is an item, not a collection.' };
    if (target.darkenedAt != null || target.state !== 'active') {
      return { ok: false, status: 409, error: 'That collection is not available, so nothing can be added to it.' };
    }
  }
  const name = input.collection;
  let changed = 0;
  let unchanged = 0;
  const refused: Refusal[] = [];
  for (const identifier of identifiers) {
    const outcome = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string; darkenedAt: Date | null }[]>(Prisma.sql`
        SELECT "id", "darkenedAt" FROM "items"."item" WHERE "identifier" = ${identifier} FOR UPDATE
      `);
      const item = rows[0];
      if (!item) return 'This item does not exist any more.';
      if (identifier === name) return 'A collection cannot be put into itself.';
      // The same freeze every other change to an item respects.
      if (item.darkenedAt != null) return 'This item was made unavailable, so it cannot be changed.';
      const have = await tx.metadataField.findMany({
        where: { itemId: item.id, key: 'collection' },
        orderBy: { idx: 'asc' },
        select: { id: true, value: true, idx: true },
      });
      const same = have.filter((r) => r.value.trim() === name);
      if (input.action === 'add') {
        if (same.length > 0) return false;
        // The collection may be being deleted right now: wait for that, then make sure it is there.
        await lockCollectionMembers(tx, [name], 'shared');
        const target = await tx.item.findUnique({ where: { identifier: name }, select: { mediatype: true } });
        if (target?.mediatype !== 'collection') return 'That collection does not exist any more.';
        const idx = have.reduce((max, r) => Math.max(max, r.idx), -1) + 1;
        await tx.metadataField.create({ data: { itemId: item.id, key: 'collection', value: name, idx } });
      } else {
        if (same.length === 0) return false;
        await tx.metadataField.deleteMany({ where: { id: { in: same.map((r) => r.id) } } });
      }
      await tx.auditLog.create({
        data: {
          actor: actor.id,
          action: input.action === 'add' ? 'item.collection.add' : 'item.collection.remove',
          target: identifier,
          detail: { collection: name, by: actor.email },
        },
      });
      return true;
    });
    if (typeof outcome === 'string') refused.push({ identifier, reason: outcome });
    else if (outcome) changed += 1;
    else unchanged += 1;
  }
  return {
    ok: true,
    changed,
    unchanged,
    refused,
    collection: { identifier: name, title: target?.metadata[0]?.value ?? name },
  };
}
