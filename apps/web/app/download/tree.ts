/**
 * Pure helpers for the /download file/folder browser (plus two small UI decisions shared with the
 * /details surface: `parentDirectoryHref` for the browser's persistent "Go to parent directory"
 * row, and `theaterMode` for which body the details theater shows).
 *
 * The ITEMS `/metadata` `files` array is FLAT: every entry's `name` is the full path within the
 * item, and a `/` in it denotes a subfolder (e.g. `derivatives/cover.jpg`). This module turns that
 * flat list into a virtual folder tree and resolves a requested path to the folder it addresses,
 * so the browser page can render one Apache-index-style level at a time. No filesystem is touched —
 * navigation is entirely in-memory over the item's own file list — so a `..` segment is not a
 * traversal risk: it simply fails to match any real folder and yields `found: false`.
 */

/** Human-readable byte size, matching archive.org's terse units (e.g. `5.2M`, `1.4K`, `695.4M`).
 *  Shared with the details page so both surfaces size files identically. archive.org always prints
 *  one decimal, however large the number (`695.4M`, `150.0M`, `1.0K`, `785.0B`). */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'K', 'M', 'G', 'T'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  // 1023.97K would print as "1024.0K": say "1.0M" instead.
  if (n >= 1023.95 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n.toFixed(1)}${units[i]}`;
}

/** Original-vs-derivative breakdown of an item's files (archive.org shows "x files" alongside
 *  "y original files" on the download explorer). `total` is every file; `derivative` counts those
 *  whose `source === 'derivative'`; everything else (original, or a missing/unknown source) counts
 *  as `original` — a conservative default while the engine emits only originals. */
export interface SourceSummary {
  total: number;
  original: number;
  derivative: number;
}

/** Tally originals vs derivatives across the item's whole (flat) file list. */
export function fileSourceSummary(files: FlatFile[]): SourceSummary {
  let derivative = 0;
  for (const f of files) if (f.source === 'derivative') derivative += 1;
  return { total: files.length, original: files.length - derivative, derivative };
}

/** Render a `SourceSummary` as the explorer's summary line: `N files · M original · K derivative`.
 *  A zero bucket is omitted; singular/plural is correct ("1 file"). Empty string for no files. */
export function formatSourceSummary(s: SourceSummary): string {
  if (s.total <= 0) return '';
  const parts = [`${s.total} ${s.total === 1 ? 'file' : 'files'}`];
  if (s.original > 0) parts.push(`${s.original} original`);
  if (s.derivative > 0) parts.push(`${s.derivative} derivative`);
  return parts.join(' · ');
}

/** A flat file entry as it arrives from `/metadata` (the subset the browser renders). */
export interface FlatFile {
  name: string;
  size?: string;
  format?: string;
  mtime?: string;
  source?: string;
}

/** A file shown at the current folder level. */
export interface BrowseFile {
  /** The leaf (last path segment) shown in the Name column. */
  name: string;
  /** The full item-relative path, used to build the download-origin URL. */
  path: string;
  /** Size in bytes (0 when unknown). */
  size: number;
  format?: string;
  mtime?: string;
  source?: string;
}

/** A subfolder shown at the current folder level. */
export interface BrowseFolder {
  /** The leaf folder name. */
  name: string;
  /** Segments from the item root down to this folder (for the deeper /download link). */
  path: string[];
  /** Total files anywhere under this folder (recursive). */
  fileCount: number;
  /** Total bytes anywhere under this folder (recursive). */
  size: number;
  /** The newest date of anything under this folder (unix seconds, as files carry it), if any has one. */
  mtime?: string;
}

/** The resolved view of one folder level. */
export interface FolderView {
  /** The resolved path (the segments that addressed this folder; `[]` at root). */
  path: string[];
  /** Immediate subfolders, name-sorted (folders render before files). */
  folders: BrowseFolder[];
  /** Immediate files, name-sorted. */
  files: BrowseFile[];
  /** Total files under this folder (recursive) — the totals row. */
  fileCount: number;
  /** Total bytes under this folder (recursive) — the totals row. */
  totalSize: number;
  /** false when `path` does not resolve to a folder in this item (bad/stale URL). */
  found: boolean;
}

interface TreeNode {
  folders: Map<string, TreeNode>;
  files: BrowseFile[];
}

/** Split a flat `name` into non-empty path segments (drops `//` and trailing `/`). */
function segmentsOf(name: string): string[] {
  return name.split('/').filter((s) => s !== '');
}

/** Build the nested folder tree from the flat file list. */
function buildTree(files: FlatFile[]): TreeNode {
  const root: TreeNode = { folders: new Map(), files: [] };
  for (const f of files) {
    const segments = segmentsOf(f.name);
    if (segments.length === 0) continue;
    const leaf = segments[segments.length - 1]!;
    let node = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      let child = node.folders.get(seg);
      if (!child) {
        child = { folders: new Map(), files: [] };
        node.folders.set(seg, child);
      }
      node = child;
    }
    node.files.push({
      name: leaf,
      path: f.name,
      size: Number(f.size) || 0,
      format: f.format,
      mtime: f.mtime,
      source: f.source,
    });
  }
  return root;
}

/** Walk the tree to the folder addressed by `path`, or null if no such folder exists. */
function resolve(root: TreeNode, path: string[]): TreeNode | null {
  let node: TreeNode = root;
  for (const seg of path) {
    const child = node.folders.get(seg);
    if (!child) return null;
    node = child;
  }
  return node;
}

/** Recursive file count + byte total for a node and everything beneath it. */
function totals(node: TreeNode): { count: number; size: number; newest: number } {
  let count = node.files.length;
  let size = node.files.reduce((s, f) => s + f.size, 0);
  // Newest file date beneath this folder (0 = none known), which is the date the folder row shows.
  let newest = 0;
  for (const f of node.files) {
    const t = Number(f.mtime);
    if (Number.isFinite(t) && t > newest) newest = t;
  }
  for (const child of node.folders.values()) {
    const sub = totals(child);
    count += sub.count;
    size += sub.size;
    if (sub.newest > newest) newest = sub.newest;
  }
  return { count, size, newest };
}

/**
 * Resolve `path` (root when empty) against the item's flat file list and return the folder level to
 * render. Folders come first (name-sorted), then files (name-sorted); the totals are recursive over
 * the whole subtree of the resolved folder. An unmatched path returns `found: false`.
 */
export function folderView(files: FlatFile[], path: string[]): FolderView {
  const root = buildTree(files);
  const node = resolve(root, path);
  if (!node) {
    return { path, folders: [], files: [], fileCount: 0, totalSize: 0, found: false };
  }
  const folders: BrowseFolder[] = [...node.folders.entries()]
    .map(([name, child]) => {
      const t = totals(child);
      return {
        name,
        path: [...path, name],
        fileCount: t.count,
        size: t.size,
        ...(t.newest > 0 ? { mtime: String(t.newest) } : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const nodeFiles = [...node.files].sort((a, b) => a.name.localeCompare(b.name));
  const t = totals(node);
  return {
    path,
    folders,
    files: nodeFiles,
    fileCount: t.count,
    totalSize: t.size,
    found: true,
  };
}

/** One hop in the /download path trail. The trail is the page's primary navigation:
 *  `{title} / Files (Root) / folder 1 / folder 2 / …`, each crumb a jump target. */
export interface PathCrumb {
  label: string;
  /** Where this crumb jumps to (an app route — followed by a Next <Link>). */
  href: string;
  /** The current folder (the last crumb) — rendered as plain text, not a link. */
  current: boolean;
}

/**
 * Build the clickable path trail shown above the file index. The first crumb is the item title and
 * jumps to its `/details` page; the second, "Files (Root)", jumps to the files root; each remaining
 * crumb is a folder segment linking to THAT folder level, so any ancestor is one click away. The
 * last crumb (the folder currently shown) is marked `current` and rendered as text.
 */
export function pathCrumbs(identifier: string, title: string, path: string[]): PathCrumb[] {
  const root = `/download/${encodeURIComponent(identifier)}`;
  const crumbs: PathCrumb[] = [
    { label: title, href: `/details/${encodeURIComponent(identifier)}`, current: false },
    { label: 'Files (Root)', href: root, current: path.length === 0 },
  ];
  for (let i = 0; i < path.length; i += 1) {
    const sub = path.slice(0, i + 1);
    crumbs.push({
      label: path[i]!,
      href: `${root}/${sub.map(encodeURIComponent).join('/')}`,
      current: i === path.length - 1,
    });
  }
  return crumbs;
}

/**
 * Where the browser's persistent "Go to parent directory" row points. In a subfolder it climbs one
 * folder level; at the item root the logical parent is the item's own `/details` page (so the
 * up-arrow always goes somewhere sensible, matching archive.org muscle memory).
 */
export function parentDirectoryHref(identifier: string, path: string[]): string {
  if (path.length === 0) return `/details/${encodeURIComponent(identifier)}`;
  const parent = path.slice(0, -1);
  const root = `/download/${encodeURIComponent(identifier)}`;
  return parent.length ? `${root}/${parent.map(encodeURIComponent).join('/')}` : root;
}

/** Which body the /details theater shows. `player`/`preview` render media; `no-preview` is the
 *  archive.org "no preview available" message block with a Show-all-files button; `empty` is an
 *  item with no files at all — a calm placeholder, never a button into an empty file browser. */
export type TheaterMode = 'player' | 'preview' | 'no-preview' | 'empty';

export function theaterMode(hasPlayer: boolean, hasPreview: boolean, fileCount: number): TheaterMode {
  if (hasPlayer) return 'player';
  if (hasPreview) return 'preview';
  return fileCount > 0 ? 'no-preview' : 'empty';
}
