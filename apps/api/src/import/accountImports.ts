import type { PrismaClient } from '@ia-foss/db';
import { IdentifierSchema } from '@ia-foss/core';
import { cutShortSentence, type AccountUpload, type CutShort } from './iaAccount.js';

/**
 * Importing everything one archive.org account uploaded.
 *
 * A row of `items.account_import` is the request ("bring in what @name uploaded"); the items
 * themselves are ordinary item imports (`items.item_import_job` rows pointing at it), worked
 * through by the same runner, one at a time, with the same storage limit and ownership rules as
 * an item someone imports by hand.
 *
 * A check: list the account's uploads on archive.org, sort them into "already here", "to import"
 * and "cannot be imported", queue the middle group, and count. Checking again later does the
 * same; an item that is here is not fetched again, so nothing is ever copied twice. An item is
 * fetched again only when its last import did not finish (and then only its missing files are
 * downloaded, because the item import skips files that are here).
 *
 * `status`: queued (waiting to ask archive.org) → listing → importing → done | incomplete |
 * failed | canceled. `incomplete` = it ran to its end but something is missing: an item could not
 * be fetched, or the list of uploads did not arrive whole. The note's first line says it in
 * words; each further line is `item name: why`.
 */
export const ACTIVE_ACCOUNT_STATUSES = ['queued', 'listing', 'importing'] as const;
export const MAX_LISTED_ITEMS = 100;
/** Named here so routes and the runner refuse the same set (see routes/ias3.ts). */
export type ReservedNames = ReadonlySet<string>;

export interface SortedUploads {
  toImport: AccountUpload[];
  alreadyHere: number;
  /** Listed on archive.org but not importable here, with the reason in words. */
  cannot: Array<{ identifier: string; why: string }>;
}

const NOT_FINISHED = new Set(['incomplete', 'failed', 'canceled']);

/**
 * Sort an account's uploads by what a check would do with each. Reads only.
 * `staff` may add to items someone else owns here, as with a single item.
 */
export async function sortUploads(
  prisma: PrismaClient,
  uploads: readonly AccountUpload[],
  who: { userId: string; staff: boolean },
  reserved: ReservedNames,
): Promise<SortedUploads> {
  const out: SortedUploads = { toImport: [], alreadyHere: 0, cannot: [] };
  const usable: AccountUpload[] = [];
  for (const u of uploads) {
    if (!IdentifierSchema.safeParse(u.identifier).success || reserved.has(u.identifier.toLowerCase())) {
      out.cannot.push({ identifier: u.identifier, why: 'its name cannot be used in this archive' });
    } else usable.push(u);
  }
  for (let i = 0; i < usable.length; i += 500) {
    const chunk = usable.slice(i, i + 500);
    const names = chunk.map((u) => u.identifier);
    const [here, jobs] = await Promise.all([
      prisma.item.findMany({
        where: { identifier: { in: names } },
        select: { identifier: true, createdById: true, darkenedAt: true },
      }),
      // Only the latest import of each item matters; an item imported many times must not make
      // this read grow without bound.
      prisma.itemImportJob.findMany({
        where: { identifier: { in: names } },
        distinct: ['identifier'],
        orderBy: [{ identifier: 'asc' }, { createdAt: 'desc' }],
        select: { identifier: true, status: true },
      }),
    ]);
    const item = new Map(here.map((r) => [r.identifier, r]));
    const lastJob = new Map<string, string>();
    for (const j of jobs) if (!lastJob.has(j.identifier)) lastJob.set(j.identifier, j.status);
    for (const u of chunk) {
      const mine = item.get(u.identifier);
      const last = lastJob.get(u.identifier);
      if (last === 'queued' || last === 'running') {
        out.alreadyHere += 1; // on its way in already
      } else if (!mine) {
        out.toImport.push(u);
      } else if (mine.darkenedAt != null) {
        out.cannot.push({ identifier: u.identifier, why: 'an item with that name was made unavailable here' });
      } else if (mine.createdById !== who.userId && !who.staff) {
        out.cannot.push({ identifier: u.identifier, why: 'an item with that name here belongs to someone else' });
      } else if (last && NOT_FINISHED.has(last)) {
        out.toImport.push(u); // here, but its last import left files behind
      } else {
        out.alreadyHere += 1;
      }
    }
  }
  return out;
}

const n = (v: number) => v.toLocaleString('en-US');

/** Why one item of an account import is not here, from how its item import ended. */
export function whyItemMissing(j: { status: string; filesFailed: number; note: string | null }): string {
  if (j.status === 'incomplete') {
    return `${n(j.filesFailed)} of its ${j.filesFailed === 1 ? 'file' : 'files'} could not be fetched`;
  }
  const first = (j.note ?? '').split('\n')[0]!.trim().replace(/\.$/, '');
  if (j.status === 'canceled') return first ? first.charAt(0).toLowerCase() + first.slice(1) : 'stopped';
  if (/archive\.org has no item/i.test(first)) return 'archive.org no longer offers it';
  if (/^The import could not run/i.test(first)) return 'archive.org did not answer for it';
  return first ? first.charAt(0).toLowerCase() + first.slice(1) : 'it could not be imported';
}

/** The note of an account import: one summary line, then `item name: why` for what is missing. */
export function accountNote(a: {
  found: number;
  alreadyHere: number;
  imported: number;
  missing: Array<{ identifier: string; why: string }>;
  cutShort: CutShort | null;
  total: number;
  stoppedWhy: string | null;
  canceled: boolean;
}): string {
  const parts = [
    `${n(a.found)} ${a.found === 1 ? 'upload' : 'uploads'} found`,
    `${n(a.alreadyHere)} already here`,
    `${n(a.imported)} imported`,
    `${n(a.missing.length)} could not be fetched`,
  ];
  let head = `${parts[0]}: ${parts.slice(1).join(', ')}.`;
  if (a.canceled) head = `Stopped. ${head}`;
  if (a.stoppedWhy === 'quota') {
    head += ' The storage limit of this account was reached, so the remaining items were not started. Everything copied so far is kept.';
  } else if (a.stoppedWhy === 'slow-down') {
    head += ' archive.org kept asking to slow down, so the remaining items were not started. Check again later.';
  }
  const cut = cutShortSentence({ cutShort: a.cutShort, total: a.total });
  if (cut) head += ` ${cut}`;
  if (a.missing.length > 0 && !a.canceled && a.stoppedWhy !== 'quota') {
    head += ' Checking again fetches only what is missing.';
  }
  const sorted = [...a.missing].sort((x, y) => x.identifier.localeCompare(y.identifier));
  const lines = sorted.slice(0, MAX_LISTED_ITEMS).map((m) => `${m.identifier}: ${m.why.replace(/\s+/g, ' ')}`);
  if (sorted.length > MAX_LISTED_ITEMS) lines.push(`and ${n(sorted.length - MAX_LISTED_ITEMS)} more`);
  return [head, ...lines].join('\n');
}

/**
 * Bring the counts of an account import up to date from its item imports, and close it when none
 * of them is waiting or running any more. Safe to call at any time, any number of times.
 */
export async function settleAccountImport(prisma: PrismaClient, id: string): Promise<void> {
  const row = await prisma.accountImport.findUnique({ where: { id } });
  if (!row || (row.status !== 'importing' && row.status !== 'canceled')) return;
  const jobs = await prisma.itemImportJob.findMany({
    where: { accountImportId: id, createdAt: { gte: row.checkStartedAt } },
    select: { identifier: true, status: true, filesFailed: true, note: true },
  });
  const pending = jobs.filter((j) => j.status === 'queued' || j.status === 'running').length;
  const imported = jobs.filter((j) => j.status === 'done').length;
  const missing = jobs
    .filter((j) => j.status !== 'done' && j.status !== 'queued' && j.status !== 'running')
    .map((j) => ({ identifier: j.identifier, why: whyItemMissing(j) }));
  if (pending > 0) {
    await prisma.accountImport.updateMany({
      where: { id, status: row.status },
      data: { imported, missing: missing.length },
    });
    return;
  }
  const cutShort = (row.cutShort as CutShort | null) ?? null;
  const canceled = row.status === 'canceled';
  const status = canceled
    ? 'canceled'
    : row.stoppedWhy === 'quota'
      ? 'failed'
      : missing.length > 0 || cutShort || row.stoppedWhy
        ? 'incomplete'
        : 'done';
  await prisma.accountImport.updateMany({
    where: { id, status: row.status },
    data: {
      status,
      imported,
      missing: missing.length,
      finishedAt: row.finishedAt ?? new Date(),
      note: accountNote({
        found: row.found, alreadyHere: row.alreadyHere, imported, missing, cutShort, total: row.listed,
        stoppedWhy: row.stoppedWhy, canceled,
      }),
    },
  });
}
