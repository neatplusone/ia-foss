/**
 * How an import ended, in words — shared by the two forms on the import page. Pure, and safe to
 * load in the browser (no server code).
 */

/** One capture a site import could not fetch, as the web engine reports it. */
export interface MissingCapture {
  url: string;
  timestamp: string;
  why: string;
}

/** One file an item import could not fetch. */
export interface MissingFile {
  name: string;
  why: string;
}

const count = (n: number) => n.toLocaleString('en-US');

/**
 * The note of an item import: its first line is a sentence; when files are missing, each further
 * line is `file name: why`, possibly ending with `and N more`.
 */
export function readItemNote(note: string | null): { summary: string; missing: MissingFile[]; more: string } {
  const [summary = '', ...rest] = (note ?? '').split('\n');
  const missing: MissingFile[] = [];
  let more = '';
  for (const line of rest) {
    const at = line.lastIndexOf(': ');
    if (at > 0) missing.push({ name: line.slice(0, at), why: line.slice(at + 2) });
    else if (line.trim()) more = line.trim();
  }
  return { summary, missing, more };
}

/** The state of an item import, as shown next to its name. */
export function itemJobLabel(j: { status: string; filesFailed: number }): string {
  switch (j.status) {
    case 'queued':
      return 'waiting';
    case 'running':
      return 'copying';
    case 'done':
      return 'finished';
    case 'incomplete':
      return `finished, ${count(j.filesFailed)} could not be fetched`;
    case 'failed':
      return 'stopped with problems';
    case 'canceled':
      return 'stopped';
    default:
      return j.status;
  }
}

/** The state of a site import, as shown next to its name. */
/** Every capture this import is missing is one that asking again cannot bring: web.archive.org
 *  lists it but does not serve it (or it is over the size limit, or excluded here). */
export function nothingMoreToFetch(j: { status: string; stats: { failed?: number; unavailable?: number } }): boolean {
  const failed = j.stats.failed ?? 0;
  return j.status === 'done' && failed > 0 && j.stats.unavailable === failed;
}

export function siteJobLabel(j: { status: string; incomplete?: boolean; stats: { failed?: number; unavailable?: number } }): string {
  switch (j.status) {
    case 'queued':
      return 'waiting';
    case 'running':
      return 'copying';
    case 'done':
      if (nothingMoreToFetch(j)) return `finished, ${count(j.stats.failed ?? 0)} not available from web.archive.org`;
      return j.incomplete || (j.stats.failed ?? 0) > 0
        ? `finished, ${count(j.stats.failed ?? 0)} could not be fetched`
        : 'finished';
    case 'failed':
      return 'stopped with problems';
    case 'canceled':
      return 'stopped';
    default:
      return j.status;
  }
}

/**
 * A site import that was cut off by a restart of the archive and went on by itself: when
 * (`2026-11-18T14:05:09Z` → "Carried on after a restart at 14:05 UTC."). '' when it never was.
 * Item imports say the same in their note, written by the items service.
 */
export function carriedOn(resumed: string | null | undefined): string {
  const m = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})/.exec(resumed ?? '');
  return m ? `Carried on after a restart at ${m[1]}:${m[2]} UTC.` : '';
}

/** `20050131` (how a job keeps its date range) → `2005-01-31` (what the form sends); else ''. */
export function dashedDate(value: string | null | undefined): string {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(value ?? '');
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

/**
 * The date range an import was limited to, for the list: "2007-01-01 to 2008-12-31",
 * "from 2007-01-01", "up to 2008-12-31"; '' when the whole history was asked for.
 */
export function importRange(from: string | null | undefined, to: string | null | undefined): string {
  const day = (v: string | null | undefined) => {
    const m = /^(\d{4})(\d{2})?(\d{2})?/.exec(v ?? '');
    return m ? [m[1], m[2], m[3]].filter(Boolean).join('-') : '';
  };
  const a = day(from);
  const b = day(to);
  if (a && b) return `${a} to ${b}`;
  if (a) return `from ${a}`;
  return b ? `up to ${b}` : '';
}

/** `20050131142500` → `2005-01-31 14:25 UTC`. */
export function captureWhen(ts: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(ts);
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]} UTC` : ts;
}
