/**
 * The file editor's tree, as plain functions (no React), so the rules can be tested.
 *
 * A folder is not a thing of its own: it is the part of a file's name before a `/`. Moving a file
 * into a folder, renaming a folder and renaming a file are all the same change — new names.
 */
export interface TreeFile {
  name: string;
  /** The item's bookkeeping files: listed, never changed. */
  system: boolean;
  /** Made here from another file; it follows that file and is not moved by itself. */
  derived: boolean;
}

export type TreeRow<F extends TreeFile> =
  | { kind: 'folder'; path: string; name: string; depth: number; files: number; open: boolean }
  | { kind: 'file'; file: F; name: string; depth: number };

export const baseName = (name: string): string => name.slice(name.lastIndexOf('/') + 1);
export const folderOf = (name: string): string => (name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '');
export const join = (folder: string, name: string): string => (folder ? `${folder}/${name}` : name);

const byName = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });

/** Every folder a set of file names and extra (still empty) folders implies, parents included. */
export function foldersOf(names: readonly string[], extra: readonly string[] = []): string[] {
  const out = new Set<string>();
  const add = (folder: string) => {
    let f = folder;
    while (f) {
      out.add(f);
      f = folderOf(f);
    }
  };
  for (const n of names) add(folderOf(n));
  for (const e of extra) add(e);
  return [...out].sort(byName);
}

/** The rows to draw, top to bottom: in each folder its folders first, then its files. */
export function treeRows<F extends TreeFile>(files: readonly F[], extra: readonly string[], closed: ReadonlySet<string>): TreeRow<F>[] {
  const folders = foldersOf(files.map((f) => f.name), extra);
  const rows: TreeRow<F>[] = [];
  const walk = (parent: string, depth: number) => {
    for (const folder of folders.filter((f) => folderOf(f) === parent)) {
      const open = !closed.has(folder);
      rows.push({
        kind: 'folder', path: folder, name: baseName(folder), depth, open,
        files: files.filter((f) => f.name.startsWith(`${folder}/`)).length,
      });
      if (open) walk(folder, depth + 1);
    }
    for (const file of files.filter((f) => folderOf(f.name) === parent).sort((a, b) => byName(a.name, b.name))) {
      rows.push({ kind: 'file', file, name: baseName(file.name), depth });
    }
  };
  walk('', 0);
  return rows;
}

/** Why this cannot be one part of a name (a file's own name, or a folder's), or '' when it can. */
export function partProblem(part: string): string {
  if (part.trim() === '') return 'Type a name.';
  if (part !== part.trim()) return 'A name cannot begin or end with a space.';
  if (part.includes('/')) return 'A name cannot contain a slash. To put a file in a folder, drag it there.';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(part)) return 'A name cannot contain a backslash.';
  if (part === '.' || part === '..') return 'That name is not allowed.';
  if (part.endsWith('_meta.xml') || part.endsWith('_files.xml')) return 'That name is kept for the item’s own files.';
  return '';
}

export type Move = { from: string; to: string };

/** The files a person may move by hand. */
export const movable = (f: TreeFile): boolean => !f.system && !f.derived;

/** Moving one file into a folder ('' is the top). Nothing when it is there already. */
export function moveIntoFolder(file: TreeFile, folder: string): Move[] {
  if (!movable(file) || folderOf(file.name) === folder) return [];
  return [{ from: file.name, to: join(folder, baseName(file.name)) }];
}

/** Renaming or moving a whole folder: every file of it that may be moved gets the new beginning. */
export function moveFolder(files: readonly TreeFile[], from: string, to: string): Move[] {
  if (from === to || to === from || to.startsWith(`${from}/`)) return [];
  return files
    .filter((f) => movable(f) && f.name.startsWith(`${from}/`))
    .map((f) => ({ from: f.name, to: `${to}${f.name.slice(from.length)}` }));
}

/** The first name among `moves` that is already taken by a file that is not itself moving away. */
export function clash(files: readonly TreeFile[], moves: readonly Move[]): string | null {
  const leaving = new Set(moves.map((m) => m.from));
  const staying = new Set(files.map((f) => f.name).filter((n) => !leaving.has(n)));
  const seen = new Set<string>();
  for (const m of moves) {
    if (staying.has(m.to) || seen.has(m.to)) return m.to;
    seen.add(m.to);
  }
  return null;
}
