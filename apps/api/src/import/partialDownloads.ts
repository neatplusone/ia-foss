import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * Downloads in progress, kept on disk so that a file cut off half-way (a restart, a connection
 * that went quiet) carries on from where it stopped instead of from its first byte.
 *
 * One file per (item, file name, advertised digests and size): if archive.org's copy changes, so
 * does the name here, and the old part is simply never picked up again. The name on disk is a
 * hash, never the remote file name. A part is removed when its file is stored or turns out to be
 * wrong; parts nobody came back for are swept after a week.
 */
export const PARTIAL_SUFFIX = '.part';
export const PARTIAL_MAX_AGE_MS = 7 * 24 * 3_600_000;

/** Parts being written right now by this process: never swept. */
const inUse = new Set<string>();

export function partialPath(
  dir: string,
  identifier: string,
  file: { name: string; md5?: string; sha1?: string; size?: string },
): string {
  const key = JSON.stringify([identifier, file.name, file.sha1 ?? '', file.md5 ?? '', file.size ?? '']);
  return path.join(dir, createHash('sha256').update(key).digest('hex') + PARTIAL_SUFFIX);
}

export function holdPartial(file: string): () => void {
  inUse.add(file);
  return () => void inUse.delete(file);
}

/** Bytes of this part on disk (0 = none). */
export async function partialSize(file: string): Promise<number> {
  return (await fs.stat(file).catch(() => null))?.size ?? 0;
}

/** Remove parts not written to for `maxAgeMs`. Returns how many went. Never throws. */
export async function sweepPartials(
  dir: string,
  maxAgeMs: number = PARTIAL_MAX_AGE_MS,
  now: number = Date.now(),
): Promise<number> {
  let removed = 0;
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.endsWith(PARTIAL_SUFFIX)) continue;
    const file = path.join(dir, name);
    if (inUse.has(file)) continue;
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile() || now - stat.mtimeMs < maxAgeMs) continue;
    if (inUse.has(file)) continue; // taken up while this was looking at it
    if (await fs.rm(file, { force: true }).then(() => true, () => false)) removed += 1;
  }
  return removed;
}

/** Remove the parts of these files of one item (the person stopped its import). Never throws. */
export async function removePartials(
  dir: string,
  identifier: string,
  files: ReadonlyArray<{ name: string; md5?: string; sha1?: string; size?: string }>,
): Promise<void> {
  for (const f of files) {
    const file = partialPath(dir, identifier, f);
    if (!inUse.has(file)) await fs.rm(file, { force: true }).catch(() => undefined);
  }
}
