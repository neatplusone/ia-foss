/**
 * Pure formatting helpers for the profile Uploads list/compact views. Kept React-free so they are
 * unit-testable on their own.
 */

/**
 * Format an item's archived timestamp (the `addeddate` ISO string) as `YYYY-MM-DD` — the house
 * date format (24-hour / ISO-8601 date), a DELIBERATE deviation from archive.org's `Mon DD, YYYY`.
 * Day granularity is enough for an archived date, so no time component is shown.
 *
 * Robust to junk: an undefined/empty/unparseable value returns `''` so the caller can omit the
 * Archived line/cell gracefully. We first try a cheap leading-`YYYY-MM-DD` slice (the shape the API
 * emits — `item.createdAt.toISOString()` or an IA `addeddate`/`publicdate`), then fall back to
 * `Date` parsing for any other valid timestamp, and give up to `''` on anything non-date.
 */
export function formatArchived(iso: string | undefined): string {
  if (!iso || typeof iso !== 'string') return '';
  const trimmed = iso.trim();
  // Fast path: a leading ISO date (optionally followed by `T`/space + time) — slice the date part.
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]|$)/.exec(trimmed);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  // Fallback: any other parseable timestamp → its UTC calendar date as YYYY-MM-DD.
  const t = Date.parse(trimmed);
  if (Number.isNaN(t)) return '';
  const d = new Date(t);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${d.getUTCFullYear()}-${mm}-${dd}`;
}
