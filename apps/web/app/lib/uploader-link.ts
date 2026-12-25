/**
 * The address of the profile of whoever uploaded an item. SERVER ONLY.
 *
 * "Uploaded by …" links to that account's uploads. An account that has not picked an address yet
 * (one made by an administrator, or one that has never opened its own pages) gets one here, from
 * its name, so the link always works. Never throws: a failure just leaves the name unlinked.
 */
import { getPrisma } from '@ia-foss/db';
import { ensureHandle } from './auto-handle';

export async function uploaderHandleFor(identifier: string): Promise<string | null> {
  try {
    const row = await getPrisma().item.findUnique({ where: { identifier }, select: { createdById: true } });
    return row?.createdById ? await ensureHandle(row.createdById) : null;
  } catch {
    return null;
  }
}

/** A name that is safe to print: archive.org's own `uploader` field is an email address. */
export function printableUploader(name: string | undefined): string | undefined {
  const v = name?.trim();
  return v && !v.includes('@') ? v : undefined;
}
