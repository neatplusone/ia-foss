'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { captureNearMonth, monthCounts, replayJumps, type NavCapture } from '../lib/replay-nav';

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

const stripScheme = (u: string) => u.replace(/^https?:\/+/i, '');
const hrefOf = (c: NavCapture) => `/web/${c.t}/${stripScheme(c.o)}`;
const when = (t: string) =>
  `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)} ${t.slice(8, 10)}:${t.slice(10, 12)}`;

/** A jump label (month or year) or arrow: a link when there is a capture to go to, greyed if not. */
function Jump({
  to,
  className,
  label,
  title,
  rel,
}: {
  to: NavCapture | null;
  className: string;
  label: string;
  title: string;
  rel?: 'prev' | 'next';
}) {
  if (!to) {
    return (
      <span className={`${className} disabled`} aria-disabled>
        {label}
      </span>
    );
  }
  return (
    <Link className={className} href={hrefOf(to)} title={`${title} · ${when(to.t)} UTC`} rel={rel}>
      {label}
    </Link>
  );
}

/**
 * The replay toolbar's navigation, as on archive.org: a capture timeline (one column per year,
 * twelve month bars each) and, beside it, the current capture's date flanked by previous / next
 * arrows and the month and year you can jump to.
 *
 * Hovering the timeline draws a marker at the month under the pointer and shows that month and
 * year in the date box; clicking opens the capture in that month (or the nearest one).
 */
export function ReplayNav({ captures, current }: { captures: NavCapture[]; current: string }) {
  const router = useRouter();
  const [hover, setHover] = useState<{ year: number; month: number } | null>(null);
  const jumps = useMemo(() => replayJumps(captures, current), [captures, current]);
  const counts = useMemo(() => monthCounts(captures), [captures]);

  const curYear = Number(current.slice(0, 4));
  const curMonth = Number(current.slice(4, 6));
  // archive.org's timeline always starts at 1996, the Wayback Machine's first year.
  const firstYear = Math.min(1996, Number(captures[0]?.t.slice(0, 4) ?? curYear));
  const lastYear = Math.max(
    Number(captures[captures.length - 1]?.t.slice(0, 4) ?? curYear),
    new Date().getUTCFullYear(),
  );
  const years: number[] = [];
  for (let y = firstYear; y <= lastYear; y++) years.push(y);
  const max = Math.max(1, ...counts.values());

  const monthAt = (e: React.MouseEvent<HTMLElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const f = (e.clientX - box.left) / Math.max(box.width, 1);
    return Math.min(12, Math.max(1, Math.floor(f * 12) + 1));
  };
  const target = hover ? captureNearMonth(captures, hover.year, hover.month) : null;

  // Calendar neighbours name the greyed labels when there is nothing to jump to.
  const prevMonName = MONTHS[(curMonth + 10) % 12]!;
  const nextMonName = MONTHS[curMonth % 12]!;

  return (
    <nav className="wb-rb-nav" aria-label="Capture navigation">
      <div className="wb-rb-tl" onMouseLeave={() => setHover(null)} aria-label="Captures over time">
        {years.map((y) => {
          const isHover = hover?.year === y;
          return (
            <button
              key={y}
              type="button"
              className={`wb-rb-tlcol${y === curYear ? ' cur' : ''}${isHover ? ' hov' : ''}`}
              onMouseMove={(e) => {
                const m = monthAt(e);
                if (!hover || hover.year !== y || hover.month !== m) setHover({ year: y, month: m });
              }}
              onFocus={() => setHover({ year: y, month: y === curYear ? curMonth : 6 })}
              onBlur={() => setHover(null)}
              onClick={(e) => {
                // Keyboard activation has no pointer position: use the focused month.
                const m = e.detail === 0 ? (hover?.month ?? 6) : monthAt(e);
                const c = captureNearMonth(captures, y, m);
                if (c) router.push(hrefOf(c));
              }}
              title={
                isHover && target
                  ? `${MONTHS[hover.month - 1]} ${y} · opens ${when(target.t)} UTC`
                  : String(y)
              }
              aria-label={`Captures in ${y}`}
            >
              {Array.from({ length: 12 }, (_, m) => {
                const c = counts.get(`${y}${String(m + 1).padStart(2, '0')}`) ?? 0;
                // The replayed capture's month and the month under the pointer are marked on the
                // month itself, its slot tinted and its bar coloured (hover wins when both).
                const mark = isHover && hover.month === m + 1 ? ' hov' : y === curYear && curMonth === m + 1 ? ' cur' : '';
                return (
                  <span key={m} className={`wb-rb-tlm${mark}`}>
                    <span
                      className="wb-rb-tlbar"
                      style={{ height: c > 0 ? `${Math.max(Math.round((c / max) * 100), 14)}%` : 0 }}
                    />
                  </span>
                );
              })}
            </button>
          );
        })}
      </div>

      <div className="wb-rb-date">
      <div className="wb-rb-jump">
        <Jump
          to={jumps.prevMonth}
          className="wb-rb-jm"
          label={jumps.prevMonth ? MONTHS[Number(jumps.prevMonth.t.slice(4, 6)) - 1]! : prevMonName}
          title="Earlier month"
        />
        <Jump to={jumps.prev} className="wb-rb-arrow" label="◀" title="Previous capture" rel="prev" />
        <Jump
          to={jumps.prevYear}
          className="wb-rb-jy"
          label={jumps.prevYear ? jumps.prevYear.t.slice(0, 4) : String(curYear - 1)}
          title="Earlier year"
        />
      </div>

      <div className={`wb-rb-current${hover ? ' hov' : ''}`} aria-current="true">
        <span className="wb-rb-cur-mon">{MONTHS[(hover?.month ?? curMonth) - 1]}</span>
        <span className="wb-rb-cur-day">{current.slice(6, 8)}</span>
        <span className="wb-rb-cur-year">{hover?.year ?? curYear}</span>
      </div>

      <div className="wb-rb-jump">
        <Jump
          to={jumps.nextMonth}
          className="wb-rb-jm"
          label={jumps.nextMonth ? MONTHS[Number(jumps.nextMonth.t.slice(4, 6)) - 1]! : nextMonName}
          title="Later month"
        />
        <Jump to={jumps.next} className="wb-rb-arrow" label="▶" title="Next capture" rel="next" />
        <Jump
          to={jumps.nextYear}
          className="wb-rb-jy"
          label={jumps.nextYear ? jumps.nextYear.t.slice(0, 4) : String(curYear + 1)}
          title="Later year"
        />
      </div>
      </div>
    </nav>
  );
}
