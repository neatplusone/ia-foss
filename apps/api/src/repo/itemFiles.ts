import { Prisma, type PrismaClient } from '@ia-foss/db';
import { fileNameProblem, isBookkeepingFile, isStaffRole, MAX_FILE_NAME } from '@ia-foss/core';
import { lockItemRow } from './prisma.js';

/**
 * RENAME files inside an item, which is also how a file is moved into a folder: a folder is only
 * the part of a file's name before a `/` (archive.org's file editor: Rename, New folder, drag).
 *
 * A rename keeps the file: its content, its earlier versions and its history stay, only the name
 * changes. What follows the name is changed with it, in the same transaction:
 *   - the files made from it here (thumbnail, waveform, text, ...) that carry its name keep
 *     carrying it: `talk.mp3` → `2019/talk.mp3` takes `talk.png` to `2019/talk.png`;
 *   - a locked file is not renamed at all (the lock goes by its name; unlock it first);
 *   - files that say they were made from it (kept from an import) say so under the new name.
 *
 * WHO: the account the item belongs to, and staff — the rule for every other change to an item.
 * NOT: the item's two bookkeeping files, a name that is taken, an item a moderator made
 * unavailable. One request is all or nothing, and its record is written with it.
 */
export const MAX_RENAMES = 500;
const MAX_NAME = MAX_FILE_NAME;

export interface RenameInput {
  actorId: string;
  identifier: string;
  moves: Array<{ from: string; to: string }>;
}

export type RenameResult =
  | { ok: true; renamed: Array<{ from: string; to: string }>; originals: Array<{ filename: string; sha256: string }> }
  | { ok: false; status: number; error: string };

const no = (status: number, error: string): RenameResult => ({ ok: false, status, error });

/** Shared with the website, which checks names before sending a file. */
export { fileNameProblem, isBookkeepingFile };

/** `a/b.tar.gz` → `a/b.tar`: the name without its last extension (a leading dot is not one). */
function stemOf(name: string): string {
  const slash = name.lastIndexOf('/');
  const dot = name.lastIndexOf('.');
  return dot > slash + 1 ? name.slice(0, dot) : name;
}

export async function renameFiles(prisma: PrismaClient, input: RenameInput): Promise<RenameResult> {
  if (input.moves.length === 0) return no(400, 'Nothing to rename.');
  if (input.moves.length > MAX_RENAMES) return no(400, `At most ${MAX_RENAMES} files can be renamed at a time.`);
  const asked = new Map<string, string>();
  for (const { from, to } of input.moves) {
    if (from === to) continue;
    if (asked.has(from)) return no(400, `“${from}” was given two new names.`);
    const problem = fileNameProblem(to);
    if (problem) return no(400, `“${to}”: ${problem}`);
    if (isBookkeepingFile(from)) return no(403, `“${from}” is one of the item’s bookkeeping files and cannot be renamed.`);
    asked.set(from, to);
  }
  if (asked.size === 0) return { ok: true, renamed: [], originals: [] };

  return prisma.$transaction(
    async (tx) => {
      const [actor, seen] = await Promise.all([
        tx.user.findUnique({ where: { id: input.actorId }, select: { id: true, role: true, email: true } }),
        tx.item.findUnique({ where: { identifier: input.identifier }, select: { id: true } }),
      ]);
      // Somebody else's item and one that does not exist read the same.
      if (!actor || !seen) return no(404, 'Item not found.');
      await lockItemRow(tx, seen.id);
      // Whose it is and whether it may be changed are read under the lock: an item that changed
      // hands, or was made unavailable, a moment ago is judged as it is now.
      const item = await tx.item.findUnique({ where: { id: seen.id }, select: { id: true, createdById: true, darkenedAt: true } });
      if (!item || !(isStaffRole(actor.role) || item.createdById === actor.id)) return no(404, 'Item not found.');
      if (item.darkenedAt != null) return no(451, 'This item is unavailable and cannot be changed.');

      // A locked file keeps its name: the lock, and the lock on the copies made from it, go by
      // that name, so a rename could leave a copy outside the lock.
      const locks = new Set(
        (await tx.metadataField.findMany({ where: { itemId: item.id, key: 'locked-file' }, select: { value: true } })).map((m) => m.value),
      );
      for (const from of asked.keys()) {
        if (locks.has(from)) return no(409, `“${from}” is locked. Unlock it before renaming or moving it.`);
      }

      const files = await tx.itemFile.findMany({
        where: { itemId: item.id },
        select: {
          id: true,
          filename: true,
          currentRevision: { select: { id: true, source: true, derivedFromId: true, fileMeta: true, payloadSha256: true, state: true } },
        },
      });
      const byName = new Map(files.map((f) => [f.filename, f]));
      for (const from of asked.keys()) {
        if (!byName.has(from)) return no(404, `“${from}” is not in this item any more. Reload the page.`);
      }

      // The files made from a renamed file that carry its name go with it.
      const parents = [...new Set(files.map((f) => f.currentRevision?.derivedFromId).filter((x): x is string => !!x))];
      const fileOfRevision = new Map(
        parents.length === 0
          ? []
          : (await tx.fileRevision.findMany({ where: { id: { in: parents } }, select: { id: true, fileId: true } })).map(
              (r) => [r.id, r.fileId] as const,
            ),
      );
      const plan = new Map(asked);
      for (const [from, to] of asked) {
        const source = byName.get(from)!;
        const oldStem = stemOf(from);
        const newStem = stemOf(to);
        for (const f of files) {
          const rev = f.currentRevision;
          if (!rev || rev.source !== 'derivative' || plan.has(f.filename) || isBookkeepingFile(f.filename)) continue;
          const said = (rev.fileMeta as { original?: unknown } | null)?.original;
          const madeFromIt =
            (rev.derivedFromId != null && fileOfRevision.get(rev.derivedFromId) === source.id) || said === from;
          if (!madeFromIt || !f.filename.startsWith(oldStem)) continue;
          const rest = f.filename.slice(oldStem.length);
          if (rest !== '' && !/^[._-]/.test(rest)) continue; // `talk2.png` is not `talk`'s
          plan.set(f.filename, newStem + rest);
        }
      }

      // A locked copy made from it is refused too: it would leave its lock behind.
      for (const from of plan.keys()) {
        if (!asked.has(from) && locks.has(from)) {
          return no(409, `“${from}”, made from a file being renamed, is locked. Unlock it first.`);
        }
      }

      const taken = new Set(files.map((f) => f.filename).filter((n) => !plan.has(n)));
      const targets = new Set<string>();
      for (const [from, to] of plan) {
        if (taken.has(to) || plan.has(to)) {
          return no(409, `There is already a file called “${to}” in this item${asked.has(from) ? '' : ` (needed for “${from}”)`}.`);
        }
        if (targets.has(to)) return no(409, `Two files would both be called “${to}”.`);
        if (!asked.has(from) && fileNameProblem(to)) return no(409, `“${from}” cannot follow under the name “${to}”.`);
        targets.add(to);
      }

      for (const [from, to] of plan) {
        await tx.itemFile.update({ where: { id: byName.get(from)!.id }, data: { filename: to } });
        await tx.$executeRaw(Prisma.sql`
          UPDATE "items"."file_revision"
             SET "fileMeta" = jsonb_set("fileMeta", '{original}', to_jsonb(${to}::text))
           WHERE "itemId" = ${item.id} AND "fileMeta" ->> 'original' = ${from}
        `);
      }
      await tx.item.update({ where: { id: item.id }, data: { updatedAt: new Date() } });
      await tx.auditLog.createMany({
        data: [...asked].map(([from, to]) => ({
          actor: actor.id,
          action: 'item.file.rename',
          target: input.identifier,
          detail: { from: from.slice(0, MAX_NAME), to: to.slice(0, MAX_NAME), by: actor.email, own: item.createdById === actor.id },
        })),
      });
      // Work queued for a file goes by its name; the caller queues it again under the new one.
      const originals = [...plan].flatMap(([from, to]) => {
        const rev = byName.get(from)!.currentRevision;
        return rev && rev.source === 'original' && rev.state === 'complete' ? [{ filename: to, sha256: rev.payloadSha256 }] : [];
      });
      return { ok: true, renamed: [...plan].map(([from, to]) => ({ from, to })), originals };
    },
    { maxWait: 10_000, timeout: 60_000 },
  );
}
