'use client';
import Link from 'next/link';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CalendarDay } from '../lib/wayback-views';
import {
  captureHref,
  captureTime,
  dayHeading,
  dayLabel,
  placePopup,
  snapshotCount,
  statusNote,
  statusTone,
  type PopupPlacement,
} from '../lib/wayback-day';

/** One year of the capture calendar: the 4x3 month grid, plus archive.org's day popup — pointing
 *  at (or focusing, or tapping) a day with captures lists that day's capture times, each a link
 *  to that capture. One popup at a time; it stays open while the pointer is over the day or the
 *  popup, and closes on leaving, Escape, or a click/tap elsewhere.
 *
 *  The popup is rendered INSIDE the day's own cell, right after the day link, so Tab moves from
 *  the day straight into its list of times. */

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
/** How long the popup survives the pointer leaving (ms) — enough to cross the small gap between
 *  the day and the popup without it vanishing. */
const CLOSE_DELAY = 160;

function daysInMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}
/** Weekday of the 1st, Sunday-based (0 = Sun … 6 = Sat) — archive.org's weeks start on Sunday. */
function firstWeekday(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1 - 1, 1)).getUTCDay();
}
/** Capture-count → dot-size bucket (1..4): more captures that day → a bigger marker,
 *  the way archive.org grows its calendar circles. */
function size(count: number): number {
  if (count >= 8) return 4;
  if (count >= 4) return 3;
  if (count >= 2) return 2;
  return 1;
}

function DayPopup({ id, day, url }: { id: string; day: CalendarDay; url: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<PopupPlacement | null>(null);

  // Measure once it is in the page, then again whenever the window changes size or scrolls
  // (the room above/below the day changes with both).
  useLayoutEffect(() => {
    const el = ref.current;
    const cell = el?.parentElement;
    if (!el || !cell) return;
    const measure = () => {
      const a = cell.getBoundingClientRect();
      setPlace(
        placePopup(
          { left: a.left, top: a.top, width: a.width, height: a.height },
          { width: el.offsetWidth, height: el.offsetHeight },
          { width: document.documentElement.clientWidth, height: window.innerHeight },
        ),
      );
    };
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, { passive: true });
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure);
    };
  }, [day]);

  return (
    <div
      ref={ref}
      id={id}
      role="dialog"
      aria-label={`Snapshots on ${dayLabel(day.date, day.count)}`}
      className={`wb-daypop${place ? ` is-${place.side} is-placed` : ''}`}
      style={
        place
          ? ({
              left: place.left,
              '--wb-daypop-room': `${place.maxHeight}px`,
              '--wb-daypop-arrow': `${place.arrowLeft}px`,
            } as React.CSSProperties)
          : undefined
      }
    >
      <span className="wb-daypop-arrow" aria-hidden />
      <div className="wb-daypop-date">{dayHeading(day.date)}</div>
      <div className="wb-daypop-count">{snapshotCount(day.count)}</div>
      <ul className="wb-daypop-list">
        {day.captures.map((c, i) => {
          const note = statusNote(c.statuscode);
          return (
            <li key={`${c.ts14}-${i}`} className={`stat-${statusTone(c.statuscode)}`} title={note ?? undefined}>
              <Link href={captureHref(c.ts14, url)} prefetch={false}>
                {captureTime(c.ts14)}
              </Link>
              {note ? <span className="sr-only">, {note}</span> : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function WaybackCalendarMonths({ year, url, days }: { year: number; url: string; days: CalendarDay[] }) {
  /** The open day, as `MM-DD`; null = no popup. */
  const [open, setOpen] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const closing = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The last press on a day: what kind of pointer, and whether that day's popup was already up. */
  const press = useRef<{ type: string; wasOpen: boolean }>({ type: 'mouse', wasOpen: false });

  const byKey = new Map<string, CalendarDay>();
  for (const d of days) {
    byKey.set(`${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`, d);
  }

  const keep = useCallback(() => {
    if (closing.current) clearTimeout(closing.current);
    closing.current = null;
  }, []);
  const show = useCallback(
    (key: string) => {
      keep();
      setOpen(key);
    },
    [keep],
  );
  const hide = useCallback(() => {
    keep();
    setOpen(null);
  }, [keep]);
  const hideSoon = useCallback(() => {
    keep();
    closing.current = setTimeout(() => setOpen(null), CLOSE_DELAY);
  }, [keep]);

  useEffect(() => keep, [keep]);

  // While a popup is up: Escape closes it (and hands focus back to its day if focus was inside
  // the popup); a press anywhere outside that day's cell closes it.
  useEffect(() => {
    if (!open) return;
    const cellOf = () => root.current?.querySelector<HTMLElement>(`[data-day="${open}"]`) ?? null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const cell = cellOf();
      const pop = cell?.querySelector('.wb-daypop');
      if (pop && pop.contains(document.activeElement)) cell?.querySelector<HTMLElement>('a.wb-cell')?.focus();
      hide();
    };
    const onPress = (e: PointerEvent) => {
      const cell = cellOf();
      if (cell && e.target instanceof Node && cell.contains(e.target)) return;
      hide();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPress);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPress);
    };
  }, [open, hide]);

  function monthGrid(month1: number) {
    const n = daysInMonth(year, month1);
    const lead = firstWeekday(year, month1);
    const cells: React.ReactNode[] = [];
    for (let i = 0; i < lead; i++) cells.push(<span key={`b${i}`} className="wb-cell blank" />);
    for (let d = 1; d <= n; d++) {
      const key = `${String(month1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const hit = byKey.get(key);
      if (!hit) {
        cells.push(
          <span key={d} className="wb-cell">
            <span className="wb-cell-n">{d}</span>
          </span>,
        );
        continue;
      }
      const isOpen = open === key;
      const popId = `wb-daypop-${year}-${key}`;
      cells.push(
        <span
          key={d}
          data-day={key}
          className={`wb-cell wb-cell-hit${isOpen ? ' is-open' : ''}`}
          onPointerEnter={(e) => {
            if (e.pointerType === 'mouse') show(key);
          }}
          onPointerLeave={(e) => {
            if (e.pointerType === 'mouse') hideSoon();
          }}
          onFocus={() => show(key)}
          onBlur={(e) => {
            if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) hideSoon();
          }}
        >
          <Link
            href={captureHref(hit.ts14, url)}
            className="wb-cell hit"
            aria-label={dayLabel(hit.date, hit.count)}
            aria-haspopup="dialog"
            aria-expanded={isOpen}
            aria-controls={isOpen ? popId : undefined}
            onPointerDown={(e) => {
              press.current = { type: e.pointerType, wasOpen: isOpen };
            }}
            onClick={(e) => {
              // A day with one capture always opens it. With several, a mouse click (the popup is
              // already up from hovering) or Enter opens the latest; a first TAP only brings the
              // popup up, so the times can be chosen — tapping the day again opens the latest.
              const p = press.current;
              press.current = { type: 'mouse', wasOpen: false };
              // `detail === 0` = keyboard activation, whatever the last pointer was.
              if (e.detail !== 0 && hit.count > 1 && p.type !== 'mouse' && !p.wasOpen) {
                e.preventDefault();
                show(key);
              }
            }}
          >
            <span className={`wb-dot size-${size(hit.count)} stat-${statusTone(hit.statuscode)}`} aria-hidden />
            <span className="wb-cell-n">{d}</span>
          </Link>
          {isOpen ? <DayPopup id={popId} day={hit} url={url} /> : null}
        </span>,
      );
    }
    return (
      <div className="wb-month" key={month1}>
        <div className="wb-month-name">{MONTHS[month1 - 1]}</div>
        <div className="wb-grid">{cells}</div>
      </div>
    );
  }

  return (
    <div className="wb-months" ref={root}>
      {Array.from({ length: 12 }, (_, i) => monthGrid(i + 1))}
    </div>
  );
}
