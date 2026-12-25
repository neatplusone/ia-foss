/** Wayback timestamp helpers (pure, no I/O).
 *
 *  A Wayback timestamp is 14 digits `YYYYMMDDhhmmss` in UTC. The individual fields
 *  have *different* moduli (months 1–12, days 1–31, 24h, 60m, 60s), so the integer
 *  value of a timestamp is monotonic with time but NOT linear in it: the numeric gap
 *  across a month/day/hour boundary is far larger than the elapsed seconds. Nearest-
 *  capture resolution must therefore compare real epoch distance, not `Number(ts)`
 *  distance (the latter mis-picks captures near field boundaries).
 */

/** Replay modifiers in the Wayback URL scheme `/web/{ts}{mod}/{url}` (CONTRACT §5):
 *  '' rewritten replay (default) · id_ identity/raw record · im_ image · if_ iframe ·
 *  js_ script · cs_ stylesheet · oe_ object/embed. */
/** `nr_` (this archive's own): a redirect that also sent a page, shown as that page instead of
 *  followed ("as sent"). */
export type ReplayModifier = '' | 'id_' | 'im_' | 'if_' | 'js_' | 'cs_' | 'oe_' | 'nr_';
const MODIFIERS = ['id_', 'im_', 'if_', 'js_', 'cs_', 'oe_', 'nr_'] as const;

/** Parse the first Wayback path segment into its timestamp and optional modifier.
 *  `20230101000000` → {timestamp, modifier:''}; `20230101id_` → {'20230101','id_'};
 *  `*` (the capture-list form) → {'*',''}. A partial timestamp (1–14 digits) is kept
 *  verbatim for {@link nearestCapture} to resolve. Returns null when the segment is
 *  neither a timestamp(+modifier) nor `*` — the caller then treats it as a list view. */
export function parseTimestampSegment(
  seg: string,
): { timestamp: string; modifier: ReplayModifier } | null {
  if (seg === '*') return { timestamp: '*', modifier: '' };
  const m = /^(\d{1,14})(id_|im_|if_|js_|cs_|oe_|nr_)?$/.exec(seg);
  if (!m) return null;
  return { timestamp: m[1], modifier: (m[2] ?? '') as ReplayModifier };
}

/** Build the path portion of a Wayback replay URL: `/web/{ts}{mod}/{url}`. The url is
 *  stored/linked verbatim (IA keeps the original scheme in the replay path). */
export function waybackReplayPath(timestamp: string, url: string, modifier: ReplayModifier = ''): string {
  return `/web/${timestamp}${modifier}/${url}`;
}

/** True when `modifier` is a recognized non-empty replay modifier. */
export function isReplayModifier(modifier: string): modifier is Exclude<ReplayModifier, ''> {
  return (MODIFIERS as readonly string[]).includes(modifier);
}

/** Lowest VALID instant of a partial timestamp's precision: month/day floor to 01,
 *  time to 00 — IA treats a short timestamp as a prefix and resolves within it.
 *  (`'2023'.padEnd(14,'0')` would be `20230000000000`, an impossible date whose
 *  epoch lands *before* 2023-01-01 and biases the nearest-match the wrong way.) */
export function padTimestamp14(partial: string): string {
  const d = partial.replace(/\D/g, '').slice(0, 14);
  const year = (d.slice(0, 4) + '0000').slice(0, 4);
  const mon = d.length >= 6 ? d.slice(4, 6) : '01';
  const day = d.length >= 8 ? d.slice(6, 8) : '01';
  const hh = d.length >= 10 ? d.slice(8, 10) : '00';
  const mi = d.length >= 12 ? d.slice(10, 12) : '00';
  const ss = d.length >= 14 ? d.slice(12, 14) : '00';
  return `${year}${mon}${day}${hh}${mi}${ss}`;
}

/** A (possibly partial) 14-digit timestamp → epoch milliseconds (UTC). */
export function ts14ToEpoch(ts: string): number {
  const t = padTimestamp14(ts);
  return Date.UTC(
    Number(t.slice(0, 4)),
    Number(t.slice(4, 6)) - 1,
    Number(t.slice(6, 8)),
    Number(t.slice(8, 10)),
    Number(t.slice(10, 12)),
    Number(t.slice(12, 14)),
  );
}

/** Pick the capture closest to a desired timestamp by true epoch distance. An exact
 *  14-digit match wins outright; otherwise the nearest row is returned, and ties
 *  (equidistant captures straddling the target) resolve to the EARLIER capture.
 *  Returns null for an empty set. Generic over any row carrying a `timestamp`. */
export function nearestCapture<T extends { timestamp: string }>(
  desired: string,
  rows: readonly T[],
): T | null {
  if (rows.length === 0) return null;
  const exact = rows.find((r) => r.timestamp === desired);
  if (exact) return exact;

  const target = ts14ToEpoch(desired);
  let best: T | null = null;
  let bestDist = Infinity;
  let bestEpoch = Infinity;
  for (const r of rows) {
    const epoch = ts14ToEpoch(r.timestamp);
    const dist = Math.abs(epoch - target);
    if (dist < bestDist || (dist === bestDist && epoch < bestEpoch)) {
      best = r;
      bestDist = dist;
      bestEpoch = epoch;
    }
  }
  return best;
}

/** The browse views above a capture listing (archive.org's tab row). */
export type BrowseView = 'calendar' | 'collections' | 'changes' | 'summary' | 'sitemap' | 'urls';

const yearStar = (year?: number | null) => (year ? `${year}0000000000*` : '*');

/**
 * The address of a browse view — archive.org's scheme:
 *   calendar     /web/*\/{url}  or  /web/{YYYY}0000000000*\/{url}
 *   collections  /web/collections/{YYYY}0000000000*\/{url}
 *   changes      /web/changes/{url}
 *   sitemap      /web/sitemap/{host}
 *   urls         /web/*\/{host}/*   (`{host}*`, archive.org's own short form, is read too)
 *   summary      /web/summary/{host}   (archive.org: /details/{host} on its web host — here
 *                /details/ is the item namespace of the same site, so it cannot be reused)
 */
export function browsePath(view: BrowseView, target: string, year?: number | null): string {
  switch (view) {
    case 'calendar':
      return `/web/${yearStar(year)}/${target}`;
    case 'collections':
      return `/web/collections/${yearStar(year)}/${target}`;
    case 'urls':
      return `/web/*/${target.replace(/\/+$/, '')}/*`;
    default:
      return `/web/${view}/${target}`;
  }
}

const YEAR_STAR = /^(\d{4})\d{0,10}\*$/;

/**
 * Read the leading path segment(s) of a browse address. Returns the view it names (null = decide
 * from the URL: `host*` is the URL list, anything else the calendar), the selected year, and the
 * remaining segments (the URL). Returns null when the address is not a browse form at all — a
 * snapshot (`/web/2005…/url`).
 */
export function parseBrowse(
  segs: readonly string[],
): { view: BrowseView | null; year: number | null; rest: string[] } | null {
  const head = segs[0] ?? '';
  if (head === '*') return { view: null, year: null, rest: segs.slice(1) };
  const y = YEAR_STAR.exec(head);
  if (y) return { view: 'calendar', year: Number(y[1]), rest: segs.slice(1) };
  if (head === 'changes' || head === 'sitemap' || head === 'summary') {
    return { view: head, year: null, rest: segs.slice(1) };
  }
  if (head === 'collections') {
    const next = segs[1] ?? '';
    const cy = YEAR_STAR.exec(next);
    if (cy) return { view: 'collections', year: Number(cy[1]), rest: segs.slice(2) };
    return { view: 'collections', year: null, rest: segs.slice(next === '*' ? 2 : 1) };
  }
  return null;
}

/**
 * The query of the archived address. In `/web/2006…/example.org/index.php?page=2` the `?page=2`
 * belongs to the archived page, but the router hands it over apart from the path: put it back.
 * `legacyView` says this page once took `?view=…` for itself: that alone is not part of an
 * address.
 */
export function archivedQuery(
  params: Record<string, string | string[] | undefined>,
  legacyView: boolean,
): string {
  const keys = Object.keys(params);
  if (legacyView && keys.join() === 'view') return '';
  // Written the way addresses usually are (%20 for a space, `&`/`=` kept), not as a form would.
  const esc = (text: string) => encodeURIComponent(text).replace(/%(2C|3A|2F|40)/g, decodeURIComponent);
  const parts: string[] = [];
  for (const key of keys) {
    const value = params[key];
    for (const one of Array.isArray(value) ? value : [value ?? '']) parts.push(`${esc(key)}=${esc(one)}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

/** `a.php?print=&page=2` → `a.php?print&page=2`: names without a value, written without `=`. */
export function bareFlags(url: string): string {
  const at = url.indexOf('?');
  if (at < 0) return url;
  return url.slice(0, at) + url.slice(at).replace(/([?&][^=&]+)=(?=&|$)/g, '$1');
}
