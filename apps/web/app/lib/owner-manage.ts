/**
 * Owner-scoped reads for the item controls (Edit / Manage / History) — SERVER ONLY.
 *
 * Every function is keyed on the SESSION user id and matches `createdById`, the same ownership rule
 * as `owner-items.ts`: a signed-in user can only ever see management data for items they created. A
 * missing item and someone else's item are indistinguishable (both null), so these pages never
 * confirm that a private identifier exists.
 */
import { addedFileConflict, foldersOfName, isStaffRole } from '@ia-foss/core';
import { getPrisma, type Db } from '@ia-foss/db';
import type { FieldChange } from './item-edit';

export interface OwnedItem {
  id: string;
  identifier: string;
  mediatype: string;
  /** Nobody picked it: the archive works it out from the files. */
  mediatypeGuessed: boolean;
  state: string;
  visibility: string;
  darkened: boolean;
  itemSize: string;
  fileCount: number;
  createdAt: Date;
  updatedAt: Date;
}

/** An item the viewer may change: their own, or anyone's when they help run the archive. */
export interface EditableItem extends OwnedItem {
  /** The viewer uploaded it. False: they are staff changing someone else's item. */
  own: boolean;
  /** The account the item belongs to (none for an item that belongs to nobody). */
  ownerId: string | null;
}

/** The item, if (and only if) `userId` created it. */
export async function getOwnedItem(
  userId: string | undefined,
  identifier: string,
  prisma: Db = getPrisma(),
): Promise<OwnedItem | null> {
  if (!userId) return null;
  const item = await loadItem(prisma, { identifier, createdById: userId });
  if (!item) return null;
  const { ownerId: _ownerId, ...owned } = item;
  return owned;
}

/**
 * The item, if `userId` may CHANGE it: they created it, or they are an owner, administrator or
 * moderator. This is the rule the items service applies to every write (`keypairCanMutateItem`),
 * so the pages and the service agree. The role is read from the database, never from the session.
 *
 * It answers "may this person edit", NOT "may this person read the files": a private item's files
 * stay behind `getOwnedItem` and the recorded staff request (`staff-access.ts`).
 */
export async function getEditableItem(
  userId: string | undefined,
  identifier: string,
  prisma: Db = getPrisma(),
): Promise<EditableItem | null> {
  if (!userId) return null;
  const item = await loadItem(prisma, { identifier });
  if (!item) return null;
  if (item.ownerId === userId) return { ...item, own: true };
  const viewer = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
  if (!viewer || !isStaffRole(viewer.role)) return null;
  return { ...item, own: false };
}

async function loadItem(
  prisma: Db,
  where: { identifier: string; createdById?: string },
): Promise<(OwnedItem & { ownerId: string | null }) | null> {
  const item = await prisma.item.findFirst({
    where,
    select: {
      id: true,
      identifier: true,
      mediatype: true,
      mediatypeGuessed: true,
      state: true,
      visibility: true,
      darkenedAt: true,
      itemSize: true,
      createdAt: true,
      updatedAt: true,
      createdById: true,
      _count: { select: { files: true } },
    },
  });
  if (!item) return null;
  return {
    ownerId: item.createdById,
    id: item.id,
    identifier: item.identifier,
    mediatype: item.mediatype,
    mediatypeGuessed: item.mediatypeGuessed,
    state: item.state,
    visibility: item.visibility,
    darkened: item.darkenedAt !== null,
    itemSize: item.itemSize.toString(),
    fileCount: item._count.files,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

/** Audit action recorded for each owner metadata edit; History reads the same action back. */
export const METADATA_EDIT_ACTION = 'item.metadata.edit';

/**
 * Record an applied metadata edit in the audit log so History can show what changed and when. The
 * engine has already persisted the write; this is the change record (key + before/after values).
 * Values are truncated — the log is a trail, not a second copy of the metadata.
 */
export async function recordMetadataEdit(
  userId: string,
  identifier: string,
  changes: FieldChange[],
  prisma: Db = getPrisma(),
): Promise<string | undefined> {
  if (changes.length === 0) return undefined;
  const clip = (vs: string[]) => vs.slice(0, 20).map((v) => (v.length > 300 ? `${v.slice(0, 300)}…` : v));
  const row = await prisma.auditLog.create({
    select: { id: true },
    data: {
      actor: userId,
      action: METADATA_EDIT_ACTION,
      target: identifier,
      detail: { changes: changes.map((c) => ({ key: c.key, from: clip(c.from), to: clip(c.to) })) },
    },
  });
  return row.id;
}

/**
 * Make a change and its record, in the order that suits who is making it.
 *
 * The uploader changing their own item: the change first, the record after and best-effort — a
 * failed record must not turn a save that worked into an error they would retry.
 *
 * Staff changing someone else's item: the items service records it, in the same transaction as
 * the change, under their name (`item.metadata.edit`, `item.file.delete`, marked `staff`). Every
 * change here goes through that service with the staff member's own key, so the record and the
 * change can neither part nor be skipped by calling the service directly — which a record written
 * here first could not promise. Nothing is recorded here as well, or it would
 * show twice.
 */
export async function withRecord<T extends { ok: boolean }>(
  own: boolean,
  record: () => Promise<string | undefined>,
  change: () => Promise<T>,
): Promise<T> {
  if (own) {
    const done = await change();
    if (done.ok) {
      try {
        await record();
      } catch (err) {
        console.error('change applied but not recorded in history', err);
      }
    }
    return done;
  }
  return change();
}

/** Audit action recorded when staff make someone else's item private or public again. */
export const STAFF_VISIBILITY_ACTION = 'item.visibility.staff';
/** Audit action recorded whenever someone picks the item's media type on its Manage page. */
export const MEDIATYPE_ACTION = 'item.mediatype';
/** Audit action recorded when staff open the edit pages of someone else's PRIVATE item. */
export const STAFF_OPEN_ACTION = 'staff.private_item.manage';

/** Audit action the items service records when a file is renamed or moved into a folder. */
export const FILE_RENAME_ACTION = 'item.file.rename';

/** Audit action recorded when the owner deletes a file in the file manager. */
export const FILE_DELETE_ACTION = 'item.file.delete';

/** Audit action the items service records when staff add or replace a file in someone else's item. */
export const FILE_UPLOAD_ACTION = 'item.file.upload';

/**
 * Why a file cannot be added under `name` to this item as it is now, or null when it can (the name
 * itself is checked with `fileNameProblem` first). The rule and its words are `addedFileConflict`;
 * the items service applies it again when the file is kept, so a change in between is caught too.
 */
export async function addFileProblem(itemId: string, name: string, prisma: Db = getPrisma()): Promise<string | null> {
  const folders = foldersOfName(name);
  const [same, asFolder, fileOnPath] = await Promise.all([
    prisma.itemFile.findUnique({
      where: { itemId_filename: { itemId, filename: name } },
      select: { currentRevision: { select: { source: true } } },
    }),
    prisma.itemFile.findFirst({ where: { itemId, filename: { startsWith: `${name}/` } }, select: { id: true } }),
    folders.length === 0
      ? Promise.resolve(null)
      : prisma.itemFile.findFirst({ where: { itemId, filename: { in: folders } }, select: { filename: true } }),
  ]);
  return addedFileConflict(name, {
    derived: same?.currentRevision?.source === 'derivative',
    isFolder: asFolder !== null,
    fileOnPath: fileOnPath?.filename ?? null,
  });
}

export async function recordFileDelete(
  userId: string,
  identifier: string,
  filename: string,
  prisma: Db = getPrisma(),
): Promise<string> {
  const row = await prisma.auditLog.create({
    select: { id: true },
    data: {
      actor: userId,
      action: FILE_DELETE_ACTION,
      target: identifier,
      detail: { filename: filename.slice(0, 1024) },
    },
  });
  return row.id;
}

export interface HistoryEvent {
  at: Date;
  kind: 'created' | 'file' | 'derive' | 'metadata';
  /** One-line summary. */
  summary: string;
  /** Optional detail lines (e.g. one per changed metadata field). */
  details: string[];
  /** Task-style status, when the event has one. */
  status?: string;
  /** Who did it, when it was not the account the item belongs to (a member of staff). */
  by?: string;
}

function show(values: string[]): string {
  if (values.length === 0) return '(empty)';
  const joined = values.join('; ');
  return joined.length > 160 ? `${joined.slice(0, 160)}…` : joined;
}

/**
 * Everything that has happened to an owned item, newest first: its creation, every file revision
 * (uploads and overwrites — revisions are immutable, CONTRACT §6.2), derive tasks, and metadata
 * edits made through the editor. Capped so a huge item cannot produce an unbounded page.
 */
export async function loadHistory(
  item: Pick<OwnedItem, 'id' | 'identifier' | 'createdAt'> & { ownerId?: string | null },
  prisma: Db = getPrisma(),
  limit = 500,
): Promise<HistoryEvent[]> {
  const [revisions, tasks, edits, uploads] = await Promise.all([
    prisma.fileRevision.findMany({
      where: { itemId: item.id },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true,
        revision: true,
        source: true,
        size: true,
        format: true,
        state: true,
        createdAt: true,
        file: { select: { filename: true } },
      },
    }),
    prisma.deriveTask.findMany({
      where: { itemId: item.id },
      orderBy: { submittime: 'desc' },
      take: limit,
      select: { taskId: true, cmd: true, module: true, status: true, submittime: true, error: true },
    }),
    prisma.auditLog.findMany({
      where: {
        action: { in: [METADATA_EDIT_ACTION, FILE_DELETE_ACTION, FILE_RENAME_ACTION, STAFF_VISIBILITY_ACTION, MEDIATYPE_ACTION] },
        target: item.identifier,
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { action: true, detail: true, createdAt: true, actor: true },
    }),
    // Staff uploads, read on their own so other changes cannot crowd them out of the cap:
    // there is at most one per revision, and revisions are capped the same way.
    prisma.auditLog.findMany({
      where: { action: FILE_UPLOAD_ACTION, target: item.identifier },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { detail: true, actor: true },
    }),
  ]);
  // Changes made by someone other than the account the item belongs to carry that person's name.
  const others = [...new Set([...edits, ...uploads].map((e) => e.actor).filter((a): a is string => !!a && a !== (item.ownerId ?? null)))];
  const names = new Map(
    others.length === 0
      ? []
      : (await prisma.user.findMany({ where: { id: { in: others } }, select: { id: true, name: true, email: true } })).map(
          (u) => [u.id, u.name || u.email] as const,
        ),
  );
  const byOf = (actor: string | null): string | undefined =>
    actor && actor !== (item.ownerId ?? null) ? (names.get(actor) ?? 'a member of staff') : undefined;

  // Staff adding to someone else's item: the record names the revision it made (by id, which a
  // rename does not change), shown once, as that revision, with who added it.
  const uploadedBy = new Map<string, string | null>();
  for (const e of uploads) {
    const id = (e.detail as { revisionId?: unknown } | null)?.revisionId;
    if (typeof id === 'string') uploadedBy.set(id, e.actor);
  }

  const events: HistoryEvent[] = [
    { at: item.createdAt, kind: 'created', summary: 'Item created', details: [] },
  ];
  for (const r of revisions) {
    const what = r.revision > 1 ? `replaced (revision ${r.revision})` : 'added';
    const by = byOf(uploadedBy.get(r.id) ?? null);
    events.push({
      at: r.createdAt,
      kind: 'file',
      summary: `${r.source === 'derivative' ? 'Derived file' : 'File'} ${r.file.filename} ${what}`,
      details: [`${r.size.toString()} bytes${r.format ? ` · ${r.format}` : ''}`],
      status: r.state,
      ...(by ? { by } : {}),
    });
  }
  for (const t of tasks) {
    events.push({
      at: t.submittime,
      kind: 'derive',
      summary: `Task ${t.taskId.toString()}: ${t.cmd} (${t.module})`,
      details: t.error ? [t.error] : [],
      status: t.status,
    });
  }
  for (const e of edits) {
    if (e.action === FILE_DELETE_ACTION) {
      const name = (e.detail as { filename?: unknown } | null)?.filename;
      events.push({
        at: e.createdAt,
        kind: 'file',
        summary: `File ${typeof name === 'string' ? name : '(unknown)'} deleted`,
        details: [],
        by: byOf(e.actor),
      });
      continue;
    }
    if (e.action === FILE_RENAME_ACTION) {
      const d = e.detail as { from?: unknown; to?: unknown } | null;
      events.push({
        at: e.createdAt,
        kind: 'file',
        summary: `File ${String(d?.from ?? '(unknown)')} renamed to ${String(d?.to ?? '(unknown)')}`,
        details: [],
        by: byOf(e.actor),
      });
      continue;
    }
    if (e.action === MEDIATYPE_ACTION) {
      const d = e.detail as { from?: unknown; to?: unknown } | null;
      events.push({
        at: e.createdAt,
        kind: 'metadata',
        summary: `Media type changed from ${String(d?.from ?? '?')} to ${String(d?.to ?? '?')}`,
        details: [],
        by: byOf(e.actor),
      });
      continue;
    }
    if (e.action === STAFF_VISIBILITY_ACTION) {
      const d = e.detail as { from?: unknown; to?: unknown } | null;
      events.push({
        at: e.createdAt,
        kind: 'metadata',
        summary: `Visibility changed from ${String(d?.from ?? '?')} to ${String(d?.to ?? '?')}`,
        details: [],
        by: byOf(e.actor),
      });
      continue;
    }
    const raw = (e.detail as { changes?: unknown } | null)?.changes;
    const changes = Array.isArray(raw) ? (raw as { key?: unknown; from?: unknown; to?: unknown }[]) : [];
    const list = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    events.push({
      at: e.createdAt,
      kind: 'metadata',
      summary: `Metadata edited (${changes.length} ${changes.length === 1 ? 'field' : 'fields'})`,
      details: changes.map((c) => `${String(c.key)}: ${show(list(c.from))} → ${show(list(c.to))}`),
      by: byOf(e.actor),
    });
  }
  return events.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, limit);
}

/** `YYYY-MM-DD HH:mm:ss` in UTC — the project's user-facing timestamp format. */
export function formatUtc(d: Date): string {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

