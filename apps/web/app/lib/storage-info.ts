/**
 * Where this archive keeps its files and how much room is left. SERVER ONLY, for administrators.
 * Asks the two services that hold files: item files (items service) and saved web pages (web
 * archive). Either may be on a local disk (free space known) or in S3 (not known here).
 */
import { INTERNAL_CALL_HEADER, internalCallBinding, signInternalCall } from '@ia-foss/core';

const ITEMS_BASE = (process.env.IA_API_BASE_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const WEB_BASE = process.env.IA_WEB_BASE_URL ?? 'http://127.0.0.1:8081';

export interface StoreInfo {
  /** null = the service did not answer */
  backend: 'local' | 's3' | null;
  kept: boolean;
  freeBytes: number | null;
  totalBytes: number | null;
  /** What is stored, counted from the archive's own records; known with S3 too. */
  usedBytes?: number | null;
  files?: number | null;
}
const NONE: StoreInfo = { backend: null, kept: true, freeBytes: null, totalBytes: null };

/** What one account asked the web archive to save: how many pages and their size as downloaded. */
export interface Saver {
  actor: string;
  bytes: number;
  saves: number;
}

export function shapeSavers(raw: unknown): Saver[] {
  const list = raw && typeof raw === 'object' ? (raw as { savers?: unknown }).savers : null;
  if (!Array.isArray(list)) return [];
  const out: Saver[] = [];
  for (const r of list.slice(0, 200)) {
    if (!r || typeof r !== 'object') continue;
    const { actor, bytes, saves } = r as Record<string, unknown>;
    if (typeof actor !== 'string' || !actor || actor.length > 255) continue;
    if (typeof bytes !== 'string' || !/^\d{1,18}$/.test(bytes)) continue;
    if (typeof saves !== 'number' || !Number.isSafeInteger(saves) || saves < 0) continue;
    out.push({ actor, bytes: Number(bytes), saves });
  }
  return out;
}

export function shapeStore(raw: unknown): StoreInfo {
  if (!raw || typeof raw !== 'object') return NONE;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'string' && /^\d{1,18}$/.test(v) ? Number(v) : null);
  const backend = r.backend === 's3' ? 's3' : r.backend === 'local' ? 'local' : null;
  const freeBytes = num(r.freeBytes);
  const totalBytes = num(r.totalBytes);
  const both = freeBytes !== null && totalBytes !== null && totalBytes > 0 && freeBytes <= totalBytes;
  const used = num(r.usedBytes);
  const files = typeof r.files === 'number' && Number.isSafeInteger(r.files) && r.files >= 0 ? r.files : null;
  return {
    backend,
    kept: r.kept !== false,
    freeBytes: both ? freeBytes : null,
    totalBytes: both ? totalBytes : null,
    ...(used !== null ? { usedBytes: used } : null),
    ...(files !== null ? { files } : null),
  };
}

/** How full, as a whole percentage, and whether that deserves a warning (under 10% or 5 GB free). */
export function fullness(s: StoreInfo): { percentUsed: number; low: boolean } | null {
  if (s.freeBytes === null || s.totalBytes === null) return null;
  const percentUsed = Math.min(100, Math.max(0, Math.round(((s.totalBytes - s.freeBytes) / s.totalBytes) * 100)));
  return { percentUsed, low: s.freeBytes < s.totalBytes * 0.1 || s.freeBytes < 5 * 1024 ** 3 };
}

async function askRaw(url: string, headers: Record<string, string>): Promise<unknown> {
  try {
    const res = await fetch(url, { cache: 'no-store', headers, signal: AbortSignal.timeout(8_000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}
const ask = async (url: string, headers: Record<string, string>) => shapeStore(await askRaw(url, headers));

/** The web archive's part, with what each account saved. */
export async function webStorage(): Promise<{ web: StoreInfo; savers: Saver[] }> {
  const raw = await askRaw(`${WEB_BASE}/internal/storage`, {});
  return { web: shapeStore(raw), savers: shapeSavers(raw) };
}

/** Uploaded files: where they are kept, plus how much there is (from the item records). */
export async function itemStorage(): Promise<StoreInfo> {
  const secret = process.env.IA_AUTH_SECRET ?? '';
  const path = '/internal/storage';
  const [store, totals] = await Promise.all([
    secret.length >= 32
      ? ask(`${ITEMS_BASE}${path}`, {
          [INTERNAL_CALL_HEADER]: signInternalCall('admin-storage', secret, Date.now(), internalCallBinding('GET', path, undefined)),
        })
      : Promise.resolve(NONE),
    import('./storage-usage').then((m) => m.itemTotals()).catch(() => null),
  ]);
  return totals ? { ...store, usedBytes: totals.bytes, files: totals.items } : store;
}

export async function storageInfo(): Promise<{ items: StoreInfo; web: StoreInfo }> {
  const [items, { web }] = await Promise.all([itemStorage(), webStorage()]);
  return { items, web };
}
