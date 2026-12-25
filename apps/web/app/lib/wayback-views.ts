/** Pure aggregations for the Wayback browse views (no I/O). Turn a flat CDX capture
 *  list into (a) a per-year capture calendar for ONE url, and (b) a grouped "URLs under
 *  this host" index for a prefix query. Both are archive.org-parity surfaces built over
 *  our own `/cdx` feed — the engine returns one row per capture, newest handling and all
 *  grouping happen here so the views stay server-rendered and honest. */
import type { CdxRow } from './api';

/** One day that has ≥1 capture. `ts14` is the LATEST capture that day (what a click opens);
 *  `statuscode` is that same representative capture's HTTP status, used to colour the day marker
 *  (2xx blue · 3xx green · 4xx/5xx orange · revisit slate) the way archive.org does. */
export interface CalendarDay {
  /** `YYYY-MM-DD` (UTC). */
  date: string;
  month: number; // 1–12
  day: number; // 1–31
  count: number;
  ts14: string;
  statuscode: string; // of the representative (latest) capture that day; '-' = revisit
  /** Every capture that day, earliest first — what the calendar's day popup lists. */
  captures: { ts14: string; statuscode: string }[];
}

export interface CalendarYear {
  year: number;
  total: number;
  /** keyed `MM-DD` → the day bucket, for O(1) grid lookup. */
  days: Map<string, CalendarDay>;
}

export interface WaybackCalendar {
  total: number;
  first?: string; // earliest ts14
  last?: string; // latest ts14
  years: CalendarYear[]; // ascending by year
}

/** Group every capture of a single URL into per-year / per-day buckets. Captures are
 *  keyed by UTC calendar day; the day's representative timestamp is its LATEST capture. */
export function buildCalendar(rows: readonly CdxRow[]): WaybackCalendar {
  const valid = rows.filter((r) => /^\d{14}$/.test(r.timestamp));
  if (valid.length === 0) return { total: 0, years: [] };

  const sorted = [...valid].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const byYear = new Map<number, CalendarYear>();

  for (const r of sorted) {
    const ts = r.timestamp;
    const year = Number(ts.slice(0, 4));
    const month = Number(ts.slice(4, 6));
    const day = Number(ts.slice(6, 8));
    const mmdd = `${ts.slice(4, 6)}-${ts.slice(6, 8)}`;

    let yc = byYear.get(year);
    if (!yc) {
      yc = { year, total: 0, days: new Map() };
      byYear.set(year, yc);
    }
    yc.total += 1;

    const existing = yc.days.get(mmdd);
    if (existing) {
      existing.count += 1;
      // sorted ascending, so a later row is a newer capture that day.
      existing.ts14 = ts;
      existing.statuscode = r.statuscode;
      existing.captures.push({ ts14: ts, statuscode: r.statuscode });
    } else {
      yc.days.set(mmdd, {
        date: `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}`,
        month,
        day,
        count: 1,
        ts14: ts,
        statuscode: r.statuscode,
        captures: [{ ts14: ts, statuscode: r.statuscode }],
      });
    }
  }

  const years = [...byYear.values()].sort((a, b) => a.year - b.year);
  return {
    total: valid.length,
    first: sorted[0]!.timestamp,
    last: sorted[sorted.length - 1]!.timestamp,
    years,
  };
}

/** One distinct URL under a host prefix, with its capture span and content stats
 *  (archive.org's URLs view columns: URL · MIME Type · From · To · Captures · Duplicates · Uniques). */
export interface UrlGroup {
  url: string; // the capture's original URL (first seen)
  urlkey: string;
  captures: number; // total capture records
  uniques: number; // distinct content (distinct SHA-1 digest) — how often it actually changed
  duplicates: number; // captures − uniques (revisits / unchanged re-captures)
  first: string; // earliest ts14 (From)
  last: string; // latest ts14 (To)
  mimetype: string; // of the latest NON-revisit capture, else the latest
  statuscode: string; // ditto
}

interface UrlAccum extends UrlGroup {
  digests: Set<string>;
}

/** Collapse a flat prefix capture list into one row per distinct URL (by urlkey),
 *  with capture count, distinct-content (uniques) / duplicate counts, first/last capture
 *  (From/To), and the latest real (non-revisit) type/status. Sorted URL (urlkey) ascending
 *  by default — archive.org's default order; the view re-sorts client-side. */
export function buildUrlIndex(rows: readonly CdxRow[]): UrlGroup[] {
  const byKey = new Map<string, UrlAccum>();

  for (const r of rows) {
    if (!/^\d{14}$/.test(r.timestamp)) continue;
    const key = r.urlkey || r.original;
    const g = byKey.get(key);
    const isRevisit = r.statuscode === '-' || r.mimetype === 'warc/revisit';
    if (!g) {
      byKey.set(key, {
        url: r.original,
        urlkey: key,
        captures: 1,
        uniques: 0,
        duplicates: 0,
        first: r.timestamp,
        last: r.timestamp,
        mimetype: r.mimetype,
        statuscode: r.statuscode,
        digests: new Set(r.digest ? [r.digest] : []),
      });
    } else {
      g.captures += 1;
      if (r.digest) g.digests.add(r.digest);
      if (r.timestamp < g.first) g.first = r.timestamp;
      if (r.timestamp >= g.last) {
        g.last = r.timestamp;
        // Prefer a real capture's type/status for the summary, but a later real one wins.
        if (!isRevisit) {
          g.mimetype = r.mimetype;
          g.statuscode = r.statuscode;
        }
      }
    }
  }

  const groups = [...byKey.values()].map(({ digests, ...g }) => {
    // Uniques = distinct archived content; a capture with no digest still counts as one unique.
    const uniques = digests.size > 0 ? digests.size : g.captures;
    return { ...g, uniques, duplicates: Math.max(0, g.captures - uniques) };
  });
  return groups.sort((a, b) => a.urlkey.localeCompare(b.urlkey));
}

/** A labelled count, sorted descending — a status/year facet row. */
export interface Tally {
  label: string;
  count: number;
}

/** A MIME-type facet row: capture count plus the number of DISTINCT URLs of that type —
 *  the two columns archive.org's Summary tab shows ("Captures" · "Unique URLs"). */
export interface MimeTally extends Tally {
  urls: number; // distinct urlkeys served with this MIME type
}

export interface SummaryStats {
  captures: number;
  urls: number; // distinct urlkeys
  first?: string;
  last?: string;
  byMime: MimeTally[]; // captures + unique-URL count per MIME, captures-descending
  byStatus: Tally[];
  byYear: Tally[]; // ascending by year label
}

/** Host-wide roll-up for the Summary tab: totals, distinct URLs, and MIME / status / per-year
 *  breakdowns over a prefix capture list. Revisits show as the `revisit` MIME / status bucket. */
export function buildSummary(rows: readonly CdxRow[]): SummaryStats {
  const valid = rows.filter((r) => /^\d{14}$/.test(r.timestamp));
  const urlkeys = new Set<string>();
  const mime = new Map<string, number>();
  const mimeUrls = new Map<string, Set<string>>(); // MIME -> distinct urlkeys of that type
  const status = new Map<string, number>();
  const year = new Map<string, number>();
  let first: string | undefined;
  let last: string | undefined;

  for (const r of valid) {
    const key = r.urlkey || r.original;
    urlkeys.add(key);
    const isRevisit = r.statuscode === '-' || r.mimetype === 'warc/revisit';
    const m = isRevisit ? 'revisit' : r.mimetype || 'unknown';
    const s = r.statuscode === '-' ? 'revisit' : r.statuscode || 'unknown';
    mime.set(m, (mime.get(m) ?? 0) + 1);
    let mu = mimeUrls.get(m);
    if (!mu) {
      mu = new Set();
      mimeUrls.set(m, mu);
    }
    mu.add(key);
    status.set(s, (status.get(s) ?? 0) + 1);
    const y = r.timestamp.slice(0, 4);
    year.set(y, (year.get(y) ?? 0) + 1);
    if (!first || r.timestamp < first) first = r.timestamp;
    if (!last || r.timestamp > last) last = r.timestamp;
  }

  const desc = (m: Map<string, number>): Tally[] =>
    [...m.entries()]
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  return {
    captures: valid.length,
    urls: urlkeys.size,
    first,
    last,
    byMime: [...mime.entries()]
      .map(([label, count]) => ({ label, count, urls: mimeUrls.get(label)?.size ?? 0 }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
    byStatus: desc(status),
    byYear: [...year.entries()]
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  };
}

// ────────────────────────────────────────────────────────────────────────────────────────────
// Changes compare grid (archive.org `/web/changes/…`). A per-YEAR day grid coloured by how much
// the page CHANGED between captures, measured as the Hamming distance between consecutive content
// SimHashes. Pure + testable; the client component renders + handles selection/recolour.
// ────────────────────────────────────────────────────────────────────────────────────────────

/** Sentinel returned by {@link hammingHex} when a distance can't be computed (a `'-'` or otherwise
 *  non-hex simhash on either side). Means "unknown", distinct from a real distance of 0 (identical).*/
export const HAMMING_UNKNOWN = -1;

/** Hamming distance (0..64) between two 16-hex 64-bit SimHashes: parse each via `BigInt('0x'+h)`,
 *  XOR, then popcount the set bits. Returns {@link HAMMING_UNKNOWN} (-1) — never throws — when either
 *  side is the `'-'` sentinel or not a 1–16 digit hex string (e.g. a non-text capture's payload). */
export function hammingHex(a: string, b: string): number {
  const hex = /^[0-9a-fA-F]{1,16}$/;
  if (!hex.test(a) || !hex.test(b)) return HAMMING_UNKNOWN;
  let x: bigint;
  try {
    x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  } catch {
    return HAMMING_UNKNOWN;
  }
  let bits = 0;
  while (x > 0n) {
    bits += Number(x & 1n);
    x >>= 1n;
  }
  return bits;
}

/** One capture of the URL as the Changes grid needs it, in chronological order. */
export interface ChangeCapture {
  ts14: string;
  simhash: string;
  statuscode: string;
  /** Hamming distance of this capture's content from the IMMEDIATELY PREVIOUS capture (over all
   *  captures of the URL, chronologically). 0 for the very first capture ("new"), and 0 when a
   *  distance is unknown (either side has no simhash) — so it reads as "no measurable change". */
  variation: number;
}

/** One UTC day that has ≥1 capture, for a year's grid. */
export interface ChangeDay {
  date: string; // YYYY-MM-DD
  month: number; // 1–12
  day: number; // 1–31
  /** Every capture that day, chronological. */
  captures: ChangeCapture[];
  /** The capture that colours the cell: the day's BIGGEST change (max variation), latest on a tie. */
  rep: ChangeCapture;
}

export interface ChangeYear {
  year: number;
  /** keyed `MM-DD` → the day bucket, for O(1) grid lookup. */
  days: Map<string, ChangeDay>;
}

export interface ChangesGrid {
  /** Years DESCENDING (newest first) — the grid renders newest year at the top. */
  years: ChangeYear[];
  /** Captures whose content differs from the previous one (variation > 0) — the "N Changes" count. */
  total: number;
  /** Min / max representative-cell variation, for scaling the Low→Hi colour ramp. */
  minVariation: number;
  maxVariation: number;
}

/** Group one URL's captures into a per-year / per-day change grid. Variation is computed over ALL
 *  captures in chronological order (first = 0 "new", later = Hamming from the previous capture); each
 *  day cell's representative capture is its biggest change that day. */
export function buildChangesGrid(rows: readonly CdxRow[]): ChangesGrid {
  const sorted = rows
    .filter((r) => /^\d{14}$/.test(r.timestamp))
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  // 1. Per-capture variation = Hamming vs the previous capture's content. Unknown → 0 (no measurable
  //    change), so a non-text capture or a pre-simhash row never fakes a "change".
  const caps: ChangeCapture[] = [];
  let prevSim: string | null = null;
  for (const r of sorted) {
    let variation = 0;
    if (prevSim !== null) {
      const h = hammingHex(r.simhash, prevSim);
      variation = h < 0 ? 0 : h;
    }
    caps.push({ ts14: r.timestamp, simhash: r.simhash, statuscode: r.statuscode, variation });
    prevSim = r.simhash;
  }

  // 2. Bucket by year/day; rep = the day's max-variation capture (later wins a tie).
  const byYear = new Map<number, ChangeYear>();
  let total = 0;
  for (const c of caps) {
    if (c.variation > 0) total += 1;
    const ts = c.ts14;
    const year = Number(ts.slice(0, 4));
    const mmdd = `${ts.slice(4, 6)}-${ts.slice(6, 8)}`;
    let yc = byYear.get(year);
    if (!yc) {
      yc = { year, days: new Map() };
      byYear.set(year, yc);
    }
    const existing = yc.days.get(mmdd);
    if (existing) {
      existing.captures.push(c);
      if (c.variation >= existing.rep.variation) existing.rep = c;
    } else {
      yc.days.set(mmdd, {
        date: `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}`,
        month: Number(ts.slice(4, 6)),
        day: Number(ts.slice(6, 8)),
        captures: [c],
        rep: c,
      });
    }
  }

  // 3. Years newest-first; min/max over representative cells for the ramp.
  const years = [...byYear.values()].sort((a, b) => b.year - a.year);
  const repVars: number[] = [];
  for (const y of years) for (const d of y.days.values()) repVars.push(d.rep.variation);
  const minVariation = repVars.length ? Math.min(...repVars) : 0;
  const maxVariation = repVars.length ? Math.max(...repVars) : 0;
  return { years, total, minVariation, maxVariation };
}

/** Recolour helper: Hamming distance of a cell's content from a chosen baseline simhash (the teal
 *  "left" selection). Returns {@link HAMMING_UNKNOWN} when it can't be measured. Pure for testing. */
export function distanceFromBaseline(cell: { simhash: string }, baselineSimhash: string): number {
  return hammingHex(cell.simhash, baselineSimhash);
}

// ────────────────────────────────────────────────────────────────────────────────────────────
// Diff view capture selectors (archive.org `/web/diff/…`: two Year·Month·capture dropdown columns).
// ────────────────────────────────────────────────────────────────────────────────────────────

/** One selectable capture for the diff view's Year·Month·exact-capture dropdowns. */
export interface DiffOption {
  ts14: string;
  year: number; // 4-digit
  month: number; // 1–12
  /** `YYYY-MM-DD HH:MM:SS` (UTC, 24-hour) — the exact-capture label archive.org shows. */
  label: string;
}

/** Turn a URL's capture rows into the ascending, de-duplicated option list the two diff selector
 *  columns are built from. Malformed timestamps are dropped; a timestamp seen twice keeps one entry
 *  (its first row). Pure + testable; the client component groups these by year/month for the cascade. */
export function buildDiffOptions(rows: readonly CdxRow[]): DiffOption[] {
  const seen = new Set<string>();
  const out: DiffOption[] = [];
  for (const r of rows) {
    const ts = r.timestamp;
    if (!/^\d{14}$/.test(ts) || seen.has(ts)) continue;
    seen.add(ts);
    out.push({
      ts14: ts,
      year: Number(ts.slice(0, 4)),
      month: Number(ts.slice(4, 6)),
      label:
        `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)} ` +
        `${ts.slice(8, 10)}:${ts.slice(10, 12)}:${ts.slice(12, 14)}`,
    });
  }
  return out.sort((a, b) => a.ts14.localeCompare(b.ts14));
}

/** A node in the Site Map tree: a path segment that is a directory, a captured URL, or both. */
export interface SiteNode {
  segment: string; // this level's path label (e.g. "images" or "logo.png")
  fullUrl?: string; // present when a capture exists at exactly this path
  captures: number; // captures at this exact URL
  subtreeCaptures: number; // captures at this node and everything beneath it
  children: SiteNode[];
}

/** Build a host path tree from a prefix capture list (archive.org Site Map). Each distinct URL is
 *  split on `/`; counts roll up the subtree so a folder shows how much lives under it. Children are
 *  sorted folders-first then by name. */
export function buildSiteTree(rows: readonly CdxRow[]): SiteNode {
  const root: SiteNode = { segment: '/', captures: 0, subtreeCaptures: 0, children: [] };

  // First fold captures per distinct URL so a URL's own count is right.
  const perUrl = new Map<string, { url: string; captures: number }>();
  for (const r of rows) {
    if (!/^\d{14}$/.test(r.timestamp)) continue;
    const key = r.urlkey || r.original;
    const e = perUrl.get(key);
    if (e) e.captures += 1;
    else perUrl.set(key, { url: r.original, captures: 1 });
  }

  for (const { url, captures } of perUrl.values()) {
    const path = url.replace(/^https?:\/\//i, '').replace(/^[^/]*/, ''); // drop scheme+host
    const segments = path.split('/').filter(Boolean);
    let node = root;
    root.subtreeCaptures += captures;
    if (segments.length === 0) {
      // The host root "/" itself.
      node.captures += captures;
      node.fullUrl = url;
      continue;
    }
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      let child = node.children.find((c) => c.segment === seg);
      if (!child) {
        child = { segment: seg, captures: 0, subtreeCaptures: 0, children: [] };
        node.children.push(child);
      }
      child.subtreeCaptures += captures;
      if (i === segments.length - 1) {
        child.captures += captures;
        child.fullUrl = url;
      }
      node = child;
    }
  }

  const sortTree = (n: SiteNode): void => {
    n.children.sort(
      (a, b) =>
        Number(b.children.length > 0) - Number(a.children.length > 0) ||
        a.segment.localeCompare(b.segment),
    );
    n.children.forEach(sortTree);
  };
  sortTree(root);
  return root;
}
