/**
 * How much the archive holds and who it belongs to. SERVER ONLY, for administrators.
 *
 * Uploaded files are counted from the item records (`item.itemSize` by the account that made the
 * item), so the figures are the same whether the files sit on a disk or in S3. Saved web pages are
 * counted by the web archive (see `storage-info`). An item's size is the size of its files as
 * uploaded; identical files are stored once, so the room really taken can be smaller.
 */
import { getPrisma } from '@ia-foss/db';
import type { PrismaClient } from '@ia-foss/db';
import type { Saver } from './storage-info';

const safe = (v: bigint | null | undefined): number => {
  const n = Number(v ?? 0n);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export async function itemTotals(prisma: PrismaClient = getPrisma()): Promise<{ bytes: number; items: number }> {
  const a = await prisma.item.aggregate({ _sum: { itemSize: true }, _count: { _all: true } });
  return { bytes: safe(a._sum.itemSize), items: a._count._all };
}

/** Upload size per account, for the accounts given (the Users table shows one page of them). */
export async function uploadBytesFor(ids: string[], prisma: PrismaClient = getPrisma()): Promise<Record<string, number>> {
  if (ids.length === 0) return {};
  const rows = await prisma.item.groupBy({
    by: ['createdById'],
    where: { createdById: { in: ids } },
    _sum: { itemSize: true },
  });
  return Object.fromEntries(rows.filter((r) => r.createdById).map((r) => [r.createdById as string, safe(r._sum.itemSize)]));
}

export interface UsageRow {
  /** null = items whose account no longer exists */
  id: string | null;
  name: string;
  email: string;
  handle: string | null;
  uploadBytes: number;
  items: number;
  savedBytes: number;
  saves: number;
}

export const USAGE_ROWS = 100;

/** Merge uploads and saved pages into one list, largest first. Pure, so it can be tested. */
export function mergeUsage(
  uploads: { id: string | null; bytes: number; items: number }[],
  savers: Saver[],
  people: Map<string, { name: string; email: string; handle: string | null }>,
): UsageRow[] {
  const rows = new Map<string, UsageRow>();
  const row = (id: string | null): UsageRow => {
    const key = id ?? '';
    let r = rows.get(key);
    if (!r) {
      const p = id ? people.get(id) : undefined;
      r = {
        id,
        name: p?.name ?? '',
        email: p?.email ?? '',
        handle: p?.handle ?? null,
        uploadBytes: 0, items: 0, savedBytes: 0, saves: 0,
      };
      rows.set(key, r);
    }
    return r;
  };
  for (const u of uploads) {
    // an item whose account is gone is counted with the other ownerless ones
    const r = row(u.id && people.has(u.id) ? u.id : null);
    r.uploadBytes += u.bytes;
    r.items += u.items;
  }
  for (const s of savers) {
    const r = row(people.has(s.actor) ? s.actor : null);
    r.savedBytes += s.bytes;
    r.saves += s.saves;
  }
  return [...rows.values()]
    .filter((r) => r.uploadBytes + r.savedBytes > 0 || r.items + r.saves > 0)
    .sort((a, b) => b.uploadBytes + b.savedBytes - (a.uploadBytes + a.savedBytes) || b.items - a.items);
}

export async function usageByAccount(savers: Saver[], prisma: PrismaClient = getPrisma()): Promise<UsageRow[]> {
  const grouped = await prisma.item.groupBy({
    by: ['createdById'],
    _sum: { itemSize: true },
    _count: { _all: true },
    orderBy: { _sum: { itemSize: 'desc' } },
    take: USAGE_ROWS,
  });
  const uploads = grouped.map((g) => ({ id: g.createdById, bytes: safe(g._sum.itemSize), items: g._count._all }));
  const ids = [...new Set([...uploads.map((u) => u.id), ...savers.map((s) => s.actor)].filter((x): x is string => Boolean(x)))];
  const found = ids.length
    ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true, username: true } })
    : [];
  const people = new Map(found.map((u) => [u.id, { name: u.name, email: u.email, handle: u.username }]));
  return mergeUsage(uploads, savers, people).slice(0, USAGE_ROWS);
}
