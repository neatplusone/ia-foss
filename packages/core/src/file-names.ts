/**
 * What a file inside an item may be called, shared by the items service (rename, upload) and the
 * website (adding files from the file editor). A folder is only the part of a name before a `/`.
 */

/** The longest file name, folders included. */
export const MAX_FILE_NAME = 1024;

/** `{id}_meta.xml` / `{id}_files.xml` and their like: written by the archive from its own records. */
export function isBookkeepingFile(name: string): boolean {
  return name.endsWith('_meta.xml') || name.endsWith('_files.xml');
}

/** Why `name` cannot be a file's name, or null when it can. */
export function fileNameProblem(name: string): string | null {
  if (name.length === 0) return 'A file needs a name.';
  if (name.length > MAX_FILE_NAME) return 'That name is too long.';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(name)) return 'A name cannot contain a backslash or control characters.';
  if (name.startsWith('/') || name.endsWith('/')) return 'A name cannot begin or end with a slash.';
  for (const part of name.split('/')) {
    if (part === '') return 'A name cannot have two slashes in a row.';
    if (part === '.' || part === '..') return 'A folder cannot be called “.” or “..”.';
    if (part !== part.trim()) return 'A name cannot begin or end with a space.';
  }
  if (isBookkeepingFile(name)) return 'That name is kept for the item’s own bookkeeping files.';
  return null;
}

/** What an item holds now that matters for adding a file under one name. */
export interface AddedNameFacts {
  /** The current revision of a file with exactly this name was made by the archive from another file. */
  derived: boolean;
  /** Some file's name begins with this name and a `/`: the name is a folder. */
  isFolder: boolean;
  /** A file whose name is one of this name's folders (`a` for `a/b.txt`), if any. */
  fileOnPath: string | null;
}

/**
 * Why a file cannot be ADDED under `name` from the website's file editor, given what the item holds
 * now, or null when it can (replacing an original of the same name is fine). A copy the archive made
 * is not replaced by hand, as it is not renamed by hand; a file and a folder cannot share a name.
 * Checked by the website before sending and again by the items service when the file is kept.
 */
export function addedFileConflict(name: string, facts: AddedNameFacts): string | null {
  if (facts.derived) {
    return `“${name}” was made by the archive from another file and cannot be replaced. Add yours under another name.`;
  }
  if (facts.isFolder) return `There is a folder called “${name}” in this item. Choose another name.`;
  if (facts.fileOnPath) return `“${facts.fileOnPath}” is a file in this item, so it cannot also be a folder.`;
  return null;
}

/** The folders a name is in, outermost first: `a/b/c.txt` → `a`, `a/b`. */
export function foldersOfName(name: string): string[] {
  const parts = name.split('/');
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'));
}
