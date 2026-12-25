/**
 * Captures made elsewhere (a .warc, .warc.gz or .wacz from ArchiveWeb.page, Browsertrix, wget…),
 * added from the import page: which files count, what the new item is called, and how each file
 * is getting on in the Wayback, said in one line.
 */
import { slugify } from '../lib/slug';

export const WEB_FILE_RE = /\.(warc(\.gz)?|wacz)$/i;

export function isWebFile(name: string): boolean {
  return WEB_FILE_RE.test(name);
}

/** "swarmtraces-2026-11-28.wacz" → "swarmtraces-2026-11-28". */
export function stemOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  return base.replace(WEB_FILE_RE, '').trim() || base;
}

/** The new item's title and address, from the first file's name ("web captures" if it has none). */
export function newItemFor(filenames: readonly string[]): { title: string; slug: string } {
  const title = stemOf(filenames[0] ?? '') || 'Web captures';
  const slug = slugify(title);
  return { title, slug: slug.length >= 3 ? slug : `web-captures-${slug}`.replace(/-+$/, '') };
}

/** Another address to try when the first is taken: name-2, name-3, … then a random ending. */
export function nextSlug(slug: string, attempt: number): string {
  const end = attempt < 6 ? String(attempt + 1) : Math.random().toString(36).slice(2, 8);
  return `${slug.slice(0, 100 - end.length - 1)}-${end}`;
}

export interface WebFileState {
  /** null: the file is in the item but not (yet) taken into the Wayback. */
  state: string | null;
  pages: number | null;
  note: string | null;
}

/** How the file is getting on, and whether to keep asking. */
export function webFileLine(s: WebFileState, waitedMs: number): { text: string; done: boolean; failed: boolean } {
  switch (s.state) {
    case 'published': {
      const n = s.pages ?? 0;
      return { text: `${n.toLocaleString('en-US')} ${n === 1 ? 'page' : 'pages'} added to the Wayback`, done: true, failed: false };
    }
    case 'failed':
      return { text: `Not added to the Wayback: ${s.note || 'the file could not be read'}`, done: true, failed: true };
    case 'withdrawn':
      return { text: 'Its pages are not shown (the file was removed or locked)', done: true, failed: false };
    case 'receiving':
    case 'stored':
    case 'indexing':
    case 'ready':
      return { text: 'Reading the pages in the file…', done: false, failed: false };
    case 'missing':
      return s.note
        ? { text: `Trying again shortly (${s.note})`, done: false, failed: false }
        : { text: 'Waiting to be read…', done: false, failed: false };
    case 'unreached':
      return { text: 'Waiting to be read…', done: false, failed: false };
    default:
      // Picked up within about 15 seconds; much longer means it will not be.
      return waitedMs > 90_000
        ? { text: 'Kept as a file, but not added to the Wayback. Only accounts allowed to import can add pages.', done: true, failed: true }
        : { text: 'Waiting to be read…', done: false, failed: false };
  }
}
