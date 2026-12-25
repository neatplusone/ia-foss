'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { CdxRow } from '../lib/api';
import {
  buildChangesGrid,
  distanceFromBaseline,
  type ChangeCapture,
  type ChangeDay,
} from '../lib/wayback-views';

/** Changes compare tool (archive.org `/web/changes/…` parity). A per-YEAR day grid: rows are months
 *  (Dec→Jan), columns are days 1–31 (day-of-month, weekday-agnostic). Each captured day is a coloured
 *  cell on a Low→Hi sequential ramp by how much the page CHANGED (SimHash variation). Hovering a day
 *  lists its snapshots, each with an `@` replay link and a `≠` "select for compare" button. Pick TWO
 *  captures (left = teal baseline, right = orange) then Compare → `/web/diff/{ts1}/{ts2}/{url}`.
 *  Once ONE capture is the baseline, the grid RE-COLOURS by Hamming distance from it and the legend
 *  switches to Close→Far. */

const stripScheme = (u: string) => u.replace(/^https?:\/\//i, '');

const MONTHS_DESC = [12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
const MONTH_ABBR = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = Array.from({ length: 31 }, (_, i) => i + 1);

/** How many days are in a given UTC month (so Feb 30 / Apr 31 render as non-days, not empty days). */
function daysInMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

/** `YYYYMMDDhhmmss` → `HH:MM:SS` (UTC). Length-based so the TSX parser never mis-reads a regex. */
function fmtTime(ts: string): string {
  return ts.length >= 14 ? `${ts.slice(8, 10)}:${ts.slice(10, 12)}:${ts.slice(12, 14)}` : ts;
}
function fmtDate(ts: string): string {
  return ts.length >= 8 ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}` : ts;
}

/** Map a value in [lo, hi] onto one of 6 ramp buckets (0 = palest … 5 = most saturated). */
function swatch(value: number, lo: number, hi: number): number {
  if (hi <= lo) return value > 0 ? 3 : 0;
  const t = (value - lo) / (hi - lo);
  return Math.max(0, Math.min(5, Math.round(t * 5)));
}

interface Selection {
  ts14: string;
  simhash: string;
  date: string;
}

export function WaybackChanges({ url, rows }: { url: string; rows: CdxRow[] }) {
  const router = useRouter();
  const grid = useMemo(() => buildChangesGrid(rows), [rows]);
  // sel[0] = teal "left" baseline, sel[1] = orange "right". Picking the first recolours by distance.
  const [sel, setSel] = useState<Selection[]>([]);
  // One year at a time (archive.org); null = the latest year with captures.
  const [pickedYear, setPickedYear] = useState<number | null>(null);
  const stripped = stripScheme(url);

  const baseline = sel.length >= 1 ? sel[0]! : null;
  const compareMode = baseline !== null;

  // In compare (baseline) mode, recolour every representative cell by its distance from the baseline
  // and rescale the ramp to the distances actually present. Otherwise use the grid's own variation.
  const { scaleLo, scaleHi, valueOf } = useMemo(() => {
    if (baseline) {
      let max = 0;
      for (const y of grid.years) {
        for (const d of y.days.values()) {
          const dist = distanceFromBaseline(d.rep, baseline.simhash);
          if (dist > max) max = dist;
        }
      }
      return {
        scaleLo: 0,
        scaleHi: max,
        valueOf: (day: ChangeDay) => {
          const dist = distanceFromBaseline(day.rep, baseline.simhash);
          return dist < 0 ? 0 : dist;
        },
      };
    }
    return {
      scaleLo: grid.minVariation,
      scaleHi: grid.maxVariation,
      valueOf: (day: ChangeDay) => day.rep.variation,
    };
  }, [baseline, grid]);

  const selectedTs = new Set(sel.map((s) => s.ts14));

  function toggleSelect(cap: ChangeCapture, date: string) {
    setSel((cur) => {
      const existing = cur.findIndex((s) => s.ts14 === cap.ts14);
      if (existing !== -1) return cur.filter((_, i) => i !== existing); // deselect
      if (cur.length >= 2) return cur; // already two chosen — clear one first
      return [...cur, { ts14: cap.ts14, simhash: cap.simhash, date }];
    });
  }
  function clearSlot(index: number) {
    setSel((cur) => cur.filter((_, i) => i !== index));
  }

  function compare() {
    if (sel.length === 2) router.push(`/web/diff/${sel[0]!.ts14}/${sel[1]!.ts14}/${stripped}`);
  }

  const hasCaptures = grid.years.length > 0;
  const latestYear = grid.years.reduce((m, y) => Math.max(m, y.year), 0);
  const shownYear = pickedYear ?? latestYear;
  const yearsAsc = [...grid.years].sort((a, b) => a.year - b.year);

  return (
    <div className="wb-ch">
      <div className="breadcrumb">Changes to</div>
      <h2 style={{ marginTop: 0, wordBreak: 'break-all' }}>{url}</h2>
      <p className="wb-ch-intro">
        Each coloured square is a day the page was captured; its shade shows how much the content
        changed. Select <b>two</b> captures to compare them side by side. Times in UTC.
      </p>

      {/* Selection top bar + Compare */}
      <div className="wb-ch-bar">
        <div className="wb-ch-slots">
          <Slot label="Left" tone="left" sel={sel[0]} onClear={() => clearSlot(0)} />
          <Slot label="Right" tone="right" sel={sel[1]} onClear={() => clearSlot(1)} />
        </div>
        <button
          type="button"
          className="wb-ch-compare"
          disabled={sel.length !== 2}
          onClick={compare}
        >
          Compare
        </button>
      </div>

      {/* Legend */}
      <div className="wb-ch-legend" aria-hidden>
        <span className="wb-ch-legend-n">
          <b>{grid.total.toLocaleString()}</b> {grid.total === 1 ? 'Change' : 'Changes'}
        </span>
        <span className="wb-ch-ramp-wrap">
          {compareMode ? 'Distance: Close' : 'Variation: Low'}
          <span className="wb-ch-ramp">
            {[0, 1, 2, 3, 4, 5].map((n) => (
              <span key={n} className={`wb-ch-sw wb-ch-v${n}`} />
            ))}
          </span>
          {compareMode ? 'Far' : 'Hi'}
        </span>
      </div>

      {!hasCaptures ? (
        <p className="notice">No captures found for this URL.</p>
      ) : (
        grid.years.filter((y) => y.year === shownYear).map((y) => (
          <section key={y.year} className="wb-ch-year">
            <div className="wb-ch-years" role="tablist" aria-label="Year">
              {yearsAsc.map((o) => (
                <button
                  key={o.year}
                  type="button"
                  role="tab"
                  aria-selected={o.year === shownYear}
                  className={o.year === shownYear ? 'active' : ''}
                  onClick={() => setPickedYear(o.year)}
                >
                  {o.year}
                </button>
              ))}
            </div>
            <div className="wb-ch-scroll">
              <div className="wb-ch-grid">
                {/* header row: blank corner + day numbers */}
                <span className="wb-ch-corner" aria-hidden />
                {DAYS.map((d) => (
                  <span key={d} className="wb-ch-colnum" aria-hidden>
                    {d}
                  </span>
                ))}
                {MONTHS_DESC.map((m) => {
                  const dim = daysInMonth(y.year, m);
                  return (
                    <Row
                      key={m}
                      year={y.year}
                      month={m}
                      dim={dim}
                      days={y.days}
                      scaleLo={scaleLo}
                      scaleHi={scaleHi}
                      valueOf={valueOf}
                      selectedTs={selectedTs}
                      baselineTs={baseline?.ts14 ?? null}
                      rightTs={sel[1]?.ts14 ?? null}
                      stripped={stripped}
                      onSelect={toggleSelect}
                    />
                  );
                })}
              </div>
            </div>
          </section>
        ))
      )}
    </div>
  );
}

function Slot({
  label,
  tone,
  sel,
  onClear,
}: {
  label: string;
  tone: 'left' | 'right';
  sel: Selection | undefined;
  onClear: () => void;
}) {
  return (
    <span className={`wb-ch-slot tone-${tone}${sel ? ' filled' : ''}`}>
      <span className="wb-ch-slot-dot" aria-hidden />
      <span className="wb-ch-slot-label">{label}</span>
      {sel ? (
        <>
          <span className="wb-ch-slot-ts">
            {sel.date} {fmtTime(sel.ts14)}
          </span>
          <button type="button" className="wb-ch-slot-x" onClick={onClear} aria-label={`Clear ${label}`}>
            ×
          </button>
        </>
      ) : (
        <span className="wb-ch-slot-empty">pick a capture</span>
      )}
    </span>
  );
}

function Row({
  year,
  month,
  dim,
  days,
  scaleLo,
  scaleHi,
  valueOf,
  selectedTs,
  baselineTs,
  rightTs,
  stripped,
  onSelect,
}: {
  year: number;
  month: number;
  dim: number;
  days: Map<string, ChangeDay>;
  scaleLo: number;
  scaleHi: number;
  valueOf: (day: ChangeDay) => number;
  selectedTs: Set<string>;
  baselineTs: string | null;
  rightTs: string | null;
  stripped: string;
  onSelect: (cap: ChangeCapture, date: string) => void;
}) {
  return (
    <>
      <span className="wb-ch-mlabel" aria-hidden>
        {MONTH_ABBR[month]}
      </span>
      {DAYS.map((d) => {
        if (d > dim) return <span key={d} className="wb-ch-cell void" aria-hidden />;
        const mmdd = `${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const day = days.get(mmdd);
        if (!day) return <span key={d} className="wb-ch-cell empty" aria-hidden />;
        const v = swatch(valueOf(day), scaleLo, scaleHi);
        const isSel = day.captures.some((c) => selectedTs.has(c.ts14));
        const selTone = day.captures.some((c) => c.ts14 === baselineTs)
          ? ' is-left'
          : day.captures.some((c) => c.ts14 === rightTs)
            ? ' is-right'
            : '';
        return (
          <span
            key={d}
            className={`wb-ch-cell hit wb-ch-v${v}${isSel ? ` is-sel${selTone}` : ''}`}
            tabIndex={0}
            role="button"
            aria-label={`${day.date}, ${day.captures.length} snapshot${day.captures.length === 1 ? '' : 's'}`}
          >
            <span className="wb-ch-pop" role="dialog">
              <span className="wb-ch-pop-head">
                {day.date} · {day.captures.length} snapshot{day.captures.length === 1 ? '' : 's'}
              </span>
              <span className="wb-ch-pop-list">
                {day.captures.map((c) => (
                  <span key={c.ts14} className="wb-ch-pop-row">
                    <span className="wb-ch-pop-time">{fmtTime(c.ts14)} UTC</span>
                    <a
                      className="wb-ch-pop-at"
                      href={`/web/${c.ts14}/${stripped}`}
                      title="Replay this snapshot"
                    >
                      @
                    </a>
                    <button
                      type="button"
                      className={`wb-ch-pop-ne${selectedTs.has(c.ts14) ? ' active' : ''}`}
                      onClick={() => onSelect(c, day.date)}
                      title={selectedTs.has(c.ts14) ? 'Deselect' : 'Select this capture to compare'}
                    >
                      ≠
                    </button>
                  </span>
                ))}
              </span>
            </span>
          </span>
        );
      })}
    </>
  );
}
