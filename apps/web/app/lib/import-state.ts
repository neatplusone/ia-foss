/**
 * Whether an item is a copy from archive.org that is not complete yet. SERVER ONLY.
 *
 * An item whose import is still running, was stopped, or could not fetch every file looks whole on
 * its page while files are missing. The page says so. Never throws: on a failure nothing is shown.
 */
import { getPrisma } from '@ia-foss/db';

export interface ImportState {
  filesDone: number;
  filesTotal: number;
  status: string;
}

/** The sentence shown on the item page, or null when the copy is complete (or was never one). */
export function importNotice(job: ImportState | null): string | null {
  if (!job || job.status === 'done') return null;
  const total = job.filesTotal;
  const count =
    total > 0
      ? ` ${Math.min(job.filesDone, total).toLocaleString('en-US')} of ${total.toLocaleString('en-US')} files are here so far.`
      : '';
  if (job.status === 'queued' || job.status === 'running') {
    return `This item is still being copied from archive.org.${count}`;
  }
  return `This copy from archive.org is not complete: some files are missing.${count}`;
}

export async function importStateOf(identifier: string): Promise<ImportState | null> {
  try {
    return await getPrisma().itemImportJob.findFirst({
      where: { identifier },
      orderBy: { createdAt: 'desc' },
      select: { filesDone: true, filesTotal: true, status: true },
    });
  } catch {
    return null;
  }
}
