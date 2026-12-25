/** Pure helpers for the replay toolbar's navigation (previous/next capture, month and year jumps,
 *  and the hoverable capture timeline). Timestamps are 14-digit UTC strings, ascending. */

export interface NavCapture {
  /** `YYYYMMDDhhmmss`. */
  t: string;
  /** Original URL as captured (the replay address keeps it verbatim). */
  o: string;
}

export interface ReplayJumps {
  prev: NavCapture | null;
  next: NavCapture | null;
  /** Nearest capture in an earlier / later calendar month. */
  prevMonth: NavCapture | null;
  nextMonth: NavCapture | null;
  /** Nearest capture in an earlier / later year. */
  prevYear: NavCapture | null;
  nextYear: NavCapture | null;
}

/** Where the arrows and the month / year labels around the current capture lead. */
export function replayJumps(ordered: readonly NavCapture[], current: string): ReplayJumps {
  const i = ordered.findIndex((c) => c.t === current);
  const before = i < 0 ? [] : ordered.slice(0, i);
  const after = i < 0 ? [] : ordered.slice(i + 1);
  const ym = current.slice(0, 6);
  const y = current.slice(0, 4);
  const last = <T,>(xs: T[], ok: (x: T) => boolean): T | null => {
    for (let k = xs.length - 1; k >= 0; k--) if (ok(xs[k]!)) return xs[k]!;
    return null;
  };
  return {
    prev: before[before.length - 1] ?? null,
    next: after[0] ?? null,
    prevMonth: last(before, (c) => c.t.slice(0, 6) < ym),
    nextMonth: after.find((c) => c.t.slice(0, 6) > ym) ?? null,
    prevYear: last(before, (c) => c.t.slice(0, 4) < y),
    nextYear: after.find((c) => c.t.slice(0, 4) > y) ?? null,
  };
}

/** Captures per month, keyed `YYYYMM`. */
export function monthCounts(ordered: readonly NavCapture[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const c of ordered) m.set(c.t.slice(0, 6), (m.get(c.t.slice(0, 6)) ?? 0) + 1);
  return m;
}

const epoch = (t: string) =>
  Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(8, 10), +t.slice(10, 12), +t.slice(12, 14));

/**
 * The capture a click on the timeline at (year, month 1–12) opens: one inside that month if there
 * is any (the one closest to mid-month), otherwise the capture nearest in time.
 */
export function captureNearMonth(
  ordered: readonly NavCapture[],
  year: number,
  month: number,
): NavCapture | null {
  if (ordered.length === 0) return null;
  const target = Date.UTC(year, month - 1, 15);
  const key = `${year}${String(month).padStart(2, '0')}`;
  const inMonth = ordered.filter((c) => c.t.startsWith(key));
  const pool = inMonth.length > 0 ? inMonth : ordered;
  let best = pool[0]!;
  let dist = Infinity;
  for (const c of pool) {
    const d = Math.abs(epoch(c.t) - target);
    if (d < dist) {
      best = c;
      dist = d;
    }
  }
  return best;
}
