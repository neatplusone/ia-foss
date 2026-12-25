/** Shared bits of the Wayback import page (`/import`) and its estimate route. Pure. */


export interface ImportEstimate {
  site: string;
  captures: number;
  urls: number;
  /** Distinct payloads that would actually be downloaded (repeats become revisit records). */
  to_fetch: number;
  /** Sum of the compressed sizes web.archive.org advertises for those payloads. */
  bytes: number;
  seconds: number;
  first: string | null;
  last: string | null;
}

export type ImportJobStatus = 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'canceled';

/** One import job as the WEB engine reports it (`/internal/backfill/jobs`). */
export interface ImportJob {
  id: string;
  site: string;
  from: string | null;
  to: string | null;
  status: ImportJobStatus;
  created: string;
  updated: string;
  stats: {
    phase?: string;
    captures?: number;
    to_fetch?: number;
    done?: number;
    responses?: number;
    revisits?: number;
    failed?: number;
    bytes?: number;
    /** RFC3339 UTC: web.archive.org asked us to wait until then. */
    waiting_until?: string | null;
    indexed?: number;
    /** Captures listed by web.archive.org that this archive already held, so were skipped. */
    already?: number;
    /** Checking what earlier imports of the site stored: how many there are, how many done. */
    to_check?: number;
    checked?: number;
    /** Captures stored wrongly by an earlier import, fetched again and replaced. */
    repaired?: number;
    error?: string;
  };
}

export const isActive = (j: ImportJob) => j.status === 'queued' || j.status === 'running';

/**
 * Captures dealt with so far. Each one ends as a downloaded page, a "same as before" record or a
 * failure, so it is the sum of the three. Not `done`: that is where the import is in the capture
 * list, and after a restart it starts again from the top, passing over what is already in the file
 * (`responses` and `revisits` count those from the start), so 41,000 kept captures showed as 1,300.
 */
export function jobHandled(j: ImportJob): number {
  const s = j.stats;
  const handled = Math.max(s.done ?? 0, (s.responses ?? 0) + (s.revisits ?? 0) + (s.failed ?? 0));
  return s.captures ? Math.min(handled, s.captures) : handled;
}

/** 0–100 for the progress bar; null while the capture list is still being fetched. */
export function jobPercent(j: ImportJob): number | null {
  if (j.status === 'done') return 100;
  const total = j.stats.captures ?? 0;
  if (!total) return null;
  return Math.min(100, Math.round((jobHandled(j) / total) * 100));
}

/** One short line describing where a job is. */
/** While web.archive.org has asked this archive to slow down (its rate limit): when the import
 *  carries on, as a time and as how long from now. */
export function rateLimitNote(until: string | null | undefined, now = Date.now()): string {
  const left = rateLimitLeft(until, now);
  return left ? ` — web.archive.org is rate-limiting this archive; carrying on at ${until!.slice(11, 19)} UTC (${left})` : '';
}

/** How long from now a rate-limit wait ends ("in 4 minutes"), or '' when there is none. */
export function rateLimitLeft(until: string | null | undefined, now = Date.now()): string {
  if (!until) return '';
  const at = Date.parse(until);
  if (Number.isNaN(at)) return '';
  const mins = Math.ceil((at - now) / 60_000);
  return mins <= 1 ? 'in about a minute' : `in ${mins} minutes`;
}

/** `wait: false` leaves out the rate-limit note, for a page that shows its time itself
 *  (in the reader's own time: see LocalTime). */
export function jobSummary(j: ImportJob, now = Date.now(), opts: { wait?: boolean } = {}): string {
  const s = j.stats;
  const n = (v?: number) => (v ?? 0).toLocaleString('en-US');
  switch (j.status) {
    case 'queued':
      return 'Waiting for the import before it to finish';
    case 'running': {
      // A "slow down" wait can come while listing as well as while downloading, and can last
      // many minutes: say so, or the import looks stuck.
      const wait = opts.wait === false ? '' : rateLimitNote(s.waiting_until, now);
      if (s.phase === 'checking')
        return s.to_check
          ? `Checking the ${n(s.to_check)} captures imported before for any stored wrongly (${n(s.checked)} done)`
          : 'Checking the captures imported before for any stored wrongly';
      if (s.phase === 'listing') return `Asking web.archive.org for the capture list${wait}`;
      if (s.phase === 'indexing') return 'Indexing the downloaded captures';
      return `${n(jobHandled(j))} of ${n(s.captures)} captures${wait}`;
    }
    case 'done':
      return (
        `${n(s.indexed)} captures imported` +
        (s.failed ? `, ${n(s.failed)} not retrievable` : '') +
        (s.already ? `, ${n(s.already)} already here` : '') +
        (s.repaired ? `, ${n(s.repaired)} stored wrongly before and now replaced` : '')
      );
    case 'failed':
      return s.error ?? 'Failed';
    case 'canceled':
      return 'Cancelled';
    default:
      return j.status;
  }
}

/** `YYYY-MM-DD` (a date input's value) → `YYYYMMDD` for the capture index; anything else → null. */
export function toCdxDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) return null;
  return `${m[1]}${m[2]}${m[3]}`;
}

/** The operator command that runs the import the page has just estimated. */
export function importCommand(site: string, from: string | null, to: string | null): string {
  return (
    `python -m ia_foss_web.backfill ${site}` +
    (from ? ` --from ${from}` : '') +
    (to ? ` --to ${to}` : '')
  );
}
