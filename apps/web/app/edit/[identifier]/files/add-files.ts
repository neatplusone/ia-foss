/**
 * Adding files from the computer to the file editor, as plain functions (no React), so the rules
 * can be tested: what name a chosen file gets, what adding it would do to the item, the waiting
 * list, and reading the files out of a dropped folder.
 *
 * These checks only say what will happen before anything is sent. The server checks the name and
 * the item again when the file arrives.
 */
import { foldersOf, join, partProblem, type TreeFile } from './file-tree';

/** The longest name, folders included (as the items service). */
export const MAX_ADDED_NAME = 1024;

/** A file of the item as the editor lists it. */
export interface ListedFile extends TreeFile {
  /** Listed for everyone, downloadable by the uploader only. */
  downloadLocked?: boolean;
}

/** What adding a file under a name does. */
export type AddVerdict =
  | { kind: 'new' }
  | { kind: 'replaces'; locked: boolean }
  | { kind: 'refused'; reason: string };

/** A chosen file and where it goes inside the folder it was added to (`disc 1/01.flac`). */
export interface Chosen {
  file: File;
  path: string;
}

/** The name a chosen file gets: the folder it was added to, then its path inside a dropped folder. */
export function addedName(folder: string, relativePath: string): string {
  const inner = relativePath.replace(/\\/g, '/').split('/').filter(Boolean).join('/');
  return join(folder, inner);
}

/** What adding a file under `name` would do to the item as it is listed (and folders made here). */
export function addVerdict(name: string, files: readonly ListedFile[], extraFolders: readonly string[] = []): AddVerdict {
  const refused = (reason: string): AddVerdict => ({ kind: 'refused', reason });
  if (name.length === 0) return refused('The file has no name.');
  if (name.length > MAX_ADDED_NAME) return refused('That name is too long.');
  for (const part of name.split('/')) {
    const problem = partProblem(part);
    if (problem) return refused(problem === 'Type a name.' ? 'A folder in this name has no name.' : problem);
  }
  const same = files.find((f) => f.name === name);
  if (same?.system) return refused('That name is kept for the item’s own files.');
  if (same?.derived) return refused('A file the archive made from another file has this name. Add yours under another name.');
  if (same) return { kind: 'replaces', locked: same.downloadLocked === true };
  if (foldersOf(files.map((f) => f.name), extraFolders).includes(name)) {
    return refused('There is a folder with this name. Choose another name.');
  }
  const parts = name.split('/');
  for (let i = 1; i < parts.length; i += 1) {
    const folder = parts.slice(0, i).join('/');
    if (files.some((f) => f.name === folder)) return refused(`“${folder}” is a file in this item, so it cannot also be a folder.`);
  }
  return { kind: 'new' };
}

export type AddStatus = 'waiting' | 'sending' | 'finishing' | 'done' | 'failed';

export interface Pending {
  /** Stable key for the row. */
  id: number;
  file: File;
  name: string;
  status: AddStatus;
  /** 0–100 while sending. */
  progress: number;
  /** Why it failed, or what it is waiting for. */
  note?: string;
}

/**
 * Put newly chosen files on the waiting list. A file for a name already waiting (or failed) takes
 * its place, as choosing a file again does on the upload page; one on its way is left to finish.
 * Files already added are cleared from the list: they are in the item now.
 */
export function enqueue(queue: readonly Pending[], added: readonly Pending[]): Pending[] {
  const names = new Set(added.map((a) => a.name));
  // Two chosen at once for one name: the later one.
  const last = new Map<string, Pending>();
  for (const a of added) {
    last.delete(a.name);
    last.set(a.name, a);
  }
  const unique = [...last.values()];
  const kept = queue.filter(
    (q) => q.status !== 'done' && !(names.has(q.name) && (q.status === 'waiting' || q.status === 'failed')),
  );
  return [...kept, ...unique];
}

/** `1.5 GB`, `320 KB`, `12 B`. */
export function sizeText(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u += 1;
  }
  return `${u === 0 ? n : n.toFixed(1)} ${units[u]}`;
}

/** The parts of the browser's file-system entries this needs (`webkitGetAsEntry`). */
export interface EntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (ok: (f: File) => void, fail: (e: unknown) => void) => void;
  createReader?: () => { readEntries: (ok: (entries: EntryLike[]) => void, fail: (e: unknown) => void) => void };
}

/** Every file under the given entries, with its path from the entry (a dropped folder keeps its name). */
export async function filesFromEntries(entries: readonly EntryLike[], prefix = ''): Promise<Chosen[]> {
  const out: Chosen[] = [];
  for (const entry of entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isFile && entry.file) {
      const file = await new Promise<File>((ok, fail) => entry.file!(ok, fail));
      out.push({ file, path });
    } else if (entry.isDirectory && entry.createReader) {
      const reader = entry.createReader();
      // A folder is read in batches (about a hundred at a time) until a batch comes back empty.
      for (;;) {
        const batch = await new Promise<EntryLike[]>((ok, fail) => reader.readEntries(ok, fail));
        if (batch.length === 0) break;
        out.push(...(await filesFromEntries(batch, path)));
      }
    }
  }
  return out;
}

/**
 * What was dropped, taken while the drop event lasts (the browser empties `dataTransfer` after it):
 * entries when the browser offers them, so dropped folders can be read; the plain files otherwise.
 */
export function dropSource(dt: DataTransfer): { entries: EntryLike[] } | { files: File[] } {
  const items = Array.from(dt.items ?? []).filter((i) => i.kind === 'file');
  const entries = items.map((i) => (i as DataTransferItem & { webkitGetAsEntry?: () => EntryLike | null }).webkitGetAsEntry?.() ?? null);
  if (entries.length > 0 && entries.every((e) => e !== null)) return { entries: entries as EntryLike[] };
  return { files: Array.from(dt.files ?? []) };
}

/** The files of a drop (see `dropSource`), each with its path. */
export async function readDrop(source: ReturnType<typeof dropSource>): Promise<Chosen[]> {
  if ('entries' in source) return filesFromEntries(source.entries);
  return source.files.map((file) => ({ file, path: file.name }));
}

/** The files picked in the browser's file or folder chooser, each with its path. */
export function filesFromInput(list: FileList | null): Chosen[] {
  return Array.from(list ?? []).map((file) => ({
    file,
    // The folder chooser names each file from the chosen folder down (`photos/2019/a.jpg`).
    path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
  }));
}
