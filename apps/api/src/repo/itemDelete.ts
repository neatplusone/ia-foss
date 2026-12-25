import { Prisma, type PrismaClient } from '@ia-foss/db';
import { isAdminRole } from '@ia-foss/core';
import { lockContent, lockQuotaRow, ownerCommittedStorage, lockCollectionMembers } from './prisma.js';
import { isCommunityCollection } from '../native/collections.js';
import { MAX_BULK_ITEMS, type Refusal } from './itemAdmin.js';

/**
 * DELETE items for good, as archive.org's "Remove items" does: the item, its files and every
 * derived file, its favourites, reviews, list entries and counters go, and the space stops
 * counting against the account. There is no undo.
 *
 * KEPT: reports about the item and what was decided on them (they lose their link to the item
 * and keep its name), the records of imports and sends, and every audit record. The NAME is not
 * given out again for a couple of hours (`DELETED_NAME_HELD_MS`, enforced where items are created):
 * links to the deleted item's files last an hour at most and are tied to the name.
 *
 * WHO: the account an item belongs to; owners and administrators for anyone's item. Moderators
 * take items down (which can be reverted) and do not delete other people's. The role is read here,
 * from the database.
 *
 * NOT DELETED, each with its own sentence:
 *   - an item a moderator made unavailable: it stays as the record of that decision;
 *   - for its uploader, an item somebody reported while the report is still open;
 *   - an item being imported or sent to archive.org right now;
 *   - a collection that still has items in it, and a community collection.
 *
 * One request is all or nothing. The audit record of each delete (who, what it was called, how
 * big, whose it was) is written in the same transaction. LOCKS in the order a move takes them
 * (itemAdmin.ts): the two admission locks, the item rows in id order, the quota rows in account
 * order.
 *
 * THE BYTES: files are stored once per content, whoever uploaded them. The transaction returns
 * the contents its items pointed at; the caller removes those nothing points at any more
 * (`reclaimBlobs`), after the transaction has committed. A failure there leaves bytes on disk
 * that nothing shows, never an item that shows without its bytes.
 */
export interface DeleteInput {
  actorId: string;
  identifiers: string[];
}

export type DeleteResult =
  | { ok: true; deleted: number; bytes: bigint; contents: string[] }
  | { ok: false; status: number; error: string; refused: Refusal[] };

interface Row {
  id: string;
  identifier: string;
  createdById: string | null;
  itemSize: bigint;
  mediatype: string;
  darkenedAt: Date | null;
}

const no = (status: number, error: string, refused: Refusal[] = []): DeleteResult => ({ ok: false, status, error, refused });

export async function deleteItems(prisma: PrismaClient, input: DeleteInput): Promise<DeleteResult> {
  const identifiers = [...new Set(input.identifiers)];
  if (identifiers.length === 0) return no(400, 'Choose at least one item.');
  if (identifiers.length > MAX_BULK_ITEMS) return no(400, `Choose at most ${MAX_BULK_ITEMS} items at a time.`);
  return prisma.$transaction(
    async (tx) => {
      const actor = await tx.user.findUnique({ where: { id: input.actorId }, select: { id: true, role: true, email: true } });
      if (!actor) return no(403, 'You must be signed in.');
      const admin = isAdminRole(actor.role);

      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'item-import-admission'}, 0))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'item-push-admission'}, 0))`;

      const rows = await tx.$queryRaw<Row[]>(Prisma.sql`
        SELECT "id", "identifier", "createdById", "itemSize", "mediatype"::text AS "mediatype", "darkenedAt"
          FROM "items"."item"
         WHERE "identifier" IN (${Prisma.join(identifiers)})
         ORDER BY "id"
           FOR UPDATE
      `);
      const found = new Map(rows.map((r) => [r.identifier, r]));
      const ids = rows.map((r) => r.id);
      // Nobody may join a chosen collection while its members are counted and it is deleted.
      await lockCollectionMembers(tx, rows.filter((r) => r.mediatype === 'collection').map((r) => r.identifier), 'exclusive');
      const [importing, sending, reported, members] = await Promise.all([
        tx.itemImportJob.findMany({
          where: { identifier: { in: identifiers }, status: { in: ['queued', 'running'] } },
          select: { identifier: true },
        }),
        tx.itemPushJob.findMany({
          where: { identifier: { in: identifiers }, status: { in: ['queued', 'running'] } },
          select: { identifier: true },
        }),
        ids.length === 0
          ? []
          : tx.takedown.findMany({ where: { itemId: { in: ids }, status: 'open' }, select: { itemId: true } }),
        // Items that say they are in one of the chosen collections, other than the chosen items.
        tx.metadataField.groupBy({
          by: ['value'],
          where: { key: 'collection', value: { in: identifiers }, ...(ids.length ? { itemId: { notIn: ids } } : {}) },
          _count: { _all: true },
        }),
      ]);
      const busyImport = new Set(importing.map((j) => j.identifier));
      const busySend = new Set(sending.map((j) => j.identifier));
      const underReport = new Set(reported.map((t) => t.itemId));
      const holds = new Map(members.map((m) => [m.value, m._count._all]));

      const refused: Refusal[] = [];
      for (const identifier of identifiers) {
        const row = found.get(identifier);
        const refuse = (reason: string) => refused.push({ identifier, reason });
        // Somebody else's item and one that does not exist read the same to a member.
        if (!row || (!admin && row.createdById !== actor.id)) {
          refuse(admin ? 'This item does not exist any more.' : 'This is not one of your uploads.');
        } else if (row.darkenedAt != null) {
          refuse('A moderator made this item unavailable. It is kept as the record of that and cannot be deleted.');
        } else if (!admin && underReport.has(row.id)) {
          refuse('Somebody reported this item and the report is still being looked at. It can be deleted once that is settled.');
        } else if (busyImport.has(identifier)) refuse('This item is being imported right now. Wait until that has finished.');
        else if (busySend.has(identifier)) refuse('This item is being sent to archive.org right now. Wait until that has finished.');
        else if (row.mediatype === 'collection' && isCommunityCollection(identifier)) {
          refuse('This is one of the community collections everyone can add to. It cannot be deleted.');
        } else if (row.mediatype === 'collection' && (holds.get(identifier) ?? 0) > 0) {
          const n = holds.get(identifier)!;
          refuse(`This collection still has ${n === 1 ? 'one item' : `${n} items`} in it. Take ${n === 1 ? 'it' : 'them'} out first.`);
        }
      }
      if (refused.length > 0) {
        return no(
          refused.length === identifiers.length && refused.every((r) => r.reason === 'This is not one of your uploads.') ? 404 : 409,
          refused.length === identifiers.length && identifiers.length === 1
            ? refused[0]!.reason
            : `Nothing was deleted, because ${refused.length === 1 ? 'one item' : `${refused.length} items`} could not be.`,
          refused,
        );
      }

      const accounts = [...new Set(rows.map((r) => r.createdById).filter((x): x is string => x != null))].sort();
      for (const id of accounts) await lockQuotaRow(tx, id);

      // What is needed after the rows are gone: the contents to look at, and what to write down.
      const [contents, titles, fileCounts, people] = await Promise.all([
        tx.fileRevision.findMany({ where: { itemId: { in: ids } }, distinct: ['payloadSha256'], select: { payloadSha256: true } }),
        tx.metadataField.findMany({ where: { itemId: { in: ids }, key: 'title', idx: 0 }, select: { itemId: true, value: true } }),
        tx.itemFile.groupBy({ by: ['itemId'], where: { itemId: { in: ids } }, _count: { _all: true } }),
        tx.user.findMany({ where: { id: { in: accounts } }, select: { id: true, email: true } }),
      ]);
      const titleOf = new Map(titles.map((t) => [t.itemId, t.value]));
      const filesOf = new Map(fileCounts.map((f) => [f.itemId, f._count._all]));
      const emailOf = new Map(people.map((u) => [u.id, u.email]));

      // A file's "current revision" pointer and the revision point at each other; the pointer goes
      // first so the rows can go in any order.
      await tx.itemFile.updateMany({ where: { itemId: { in: ids } }, data: { currentRevisionId: null } });
      // Reports are a record of their own: they let go of the item and stay.
      await tx.takedown.updateMany({ where: { itemId: { in: ids } }, data: { itemId: null } });
      await tx.item.deleteMany({ where: { id: { in: ids } } });
      for (const id of accounts) {
        await tx.quota.update({ where: { userId: id }, data: { storageBytes: await ownerCommittedStorage(tx, id) } });
      }

      await tx.auditLog.createMany({
        data: rows.map((r) => ({
          actor: actor.id,
          action: 'item.delete',
          target: r.identifier,
          detail: {
            title: (titleOf.get(r.id) ?? '').slice(0, 300),
            kind: r.mediatype,
            bytes: r.itemSize.toString(),
            files: filesOf.get(r.id) ?? 0,
            uploader: r.createdById,
            uploaderEmail: r.createdById ? (emailOf.get(r.createdById) ?? null) : null,
            by: actor.email,
            own: r.createdById === actor.id,
            together: rows.length,
          },
        })),
      });
      return {
        ok: true,
        deleted: rows.length,
        bytes: rows.reduce((sum, r) => sum + r.itemSize, 0n),
        contents: contents.map((c) => c.payloadSha256),
      };
    },
    { maxWait: 10_000, timeout: 120_000 },
  );
}

/**
 * Remove the stored contents nothing points at any more. Called after a delete has committed.
 * Returns how many were removed. One content failing does not stop the rest. A few are looked at
 * side by side, as each is a round trip to the store: one at a time, an item of 62,500 files took
 * well over an hour. Each holds a database connection while the store answers, so there are at
 * most `RECLAIM_LANES` for the whole process, however many deletes run at once.
 *
 * Each content is looked at and removed under its own lock (`lockContent`, exclusive). Recording a
 * file takes the same lock and checks the content is still there, so an upload of the very same
 * bytes either is seen here and keeps them, or finds them gone and is asked to send them again.
 */
export async function reclaimBlobs(
  prisma: PrismaClient,
  store: { delete(sha256: string): Promise<void> },
  contents: readonly string[],
  onError: (err: unknown, sha256: string) => void = () => undefined,
): Promise<number> {
  let removed = 0;
  let next = 0;
  const one = async (sha256: string) => {
    await reclaimLane.take();
    try {
      const gone = await prisma.$transaction(
        async (tx) => {
          await lockContent(tx, sha256, 'exclusive');
          if (await tx.fileRevision.findFirst({ where: { payloadSha256: sha256 }, select: { id: true } })) return false;
          await store.delete(sha256);
          return true;
        },
        // Well past the most a store delete may take (S3BlobStore breaks one off after 60 s, its
        // retries included): the lock must still be held when the delete lands, or an upload of
        // the same bytes could record them in between and then lose them.
        { maxWait: 10_000, timeout: 150_000 },
      );
      if (gone) removed += 1;
    } catch (err) {
      onError(err, sha256);
    } finally {
      reclaimLane.give();
    }
  };
  const lane = async () => {
    while (next < contents.length) await one(contents[next++]!);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(RECLAIM_LANES, contents.length)) }, lane));
  return removed;
}

/** How many contents the whole process removes at once (each holds a database connection). */
export const RECLAIM_LANES = 4;

/** A count of free lanes, shared by every reclaim in the process. */
const reclaimLane = (() => {
  let free = RECLAIM_LANES;
  const waiting: Array<() => void> = [];
  return {
    take: (): Promise<void> => {
      if (free > 0) {
        free -= 1;
        return Promise.resolve();
      }
      return new Promise((resolve) => waiting.push(resolve));
    },
    give: (): void => {
      const nextWaiting = waiting.shift();
      if (nextWaiting) nextWaiting();
      else free += 1;
    },
  };
})();
