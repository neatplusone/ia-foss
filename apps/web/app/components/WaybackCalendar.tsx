import Link from 'next/link';
import { browsePath } from '../lib/wayback';
import { statusTone } from '../lib/wayback-day';
import type { CalendarYear, WaybackCalendar as Cal } from '../lib/wayback-views';
import { WaybackCalendarMonths } from './WaybackCalendarMonths';

/** archive.org-parity capture calendar for a single URL, built over our own `/cdx` feed.
 *  Server-rendered: a "Saved N times between X and Y" line, a year strip (every year from the
 *  first capture to now, twelve month bars each, the selected year highlighted), then ONE year's
 *  compact 4x3 month grid — capture days are circles sized by count, linking to that day's latest
 *  snapshot, with a popup listing every capture time that day (`WaybackCalendarMonths`).
 *  Picking a year in the strip goes to that year's address (see `browsePath`). */

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/** `YYYYMMDDhhmmss` -> `YYYY-MM-DD` (UTC); the house date rule. Length-based, not a regex
 *  literal, so Turbopack/SWC's TSX parser never mis-reads it. */
function fmtDay(ts: string): string {
  return ts.length >= 8 ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}` : ts;
}

/** The status colours archive.org explains on the calendar. Blue (2xx) is the default and needs
 *  no explainer; these are shown only for the statuses that actually occur in the shown year. */
const STATUS_LEGEND: { key: string; label: string }[] = [
  { key: 'redir', label: 'redirect (3xx)' },
  { key: 'notfound', label: 'not found (4xx)' },
  { key: 'error', label: 'server error (5xx)' },
  { key: 'rev', label: 'revisit' },
];

/** The distinct marker tones present in one year — drives that year's colour explainer. */
function yearTones(y: CalendarYear): Set<string> {
  const s = new Set<string>();
  for (const d of y.days.values()) s.add(statusTone(d.statuscode));
  return s;
}

/** Captures per month (index 0 = January) of one year. */
function monthCounts(y: CalendarYear | undefined): number[] {
  const out = new Array<number>(12).fill(0);
  if (y) for (const d of y.days.values()) out[d.month - 1]! += d.count;
  return out;
}

/** The year strip (archive.org's sparkline): one column per year from the first capture to now,
 *  twelve month bars in each, the shown year highlighted. Every column selects that year. */
function Timeline({ years, selected, url }: { years: CalendarYear[]; selected: number; url: string }) {
  const byYear = new Map(years.map((y) => [y.year, y]));
  const currentYear = new Date().getUTCFullYear();
  const firstYear = Math.min(years[0]!.year, selected);
  const lastYear = Math.max(years[years.length - 1]!.year, currentYear, selected);
  const maxMonth = Math.max(1, ...years.flatMap((y) => monthCounts(y)));
  const span: number[] = [];
  for (let y = firstYear; y <= lastYear; y++) span.push(y);

  return (
    <div className="wb-timeline" aria-label="Captures per year">
      {span.map((y) => {
        const yc = byYear.get(y);
        const total = yc?.total ?? 0;
        return (
          <Link
            key={y}
            href={browsePath('calendar', url, y)}
            className={`wb-tl-col${y === selected ? ' is-selected' : ''}`}
            title={`${y}: ${total} capture${total === 1 ? '' : 's'}`}
            aria-current={y === selected ? 'true' : undefined}
            scroll={false}
          >
            <span className="wb-tl-track" aria-hidden>
              {monthCounts(yc).map((c, m) => (
                <span
                  key={m}
                  className="wb-tl-bar"
                  style={{ height: c > 0 ? `${Math.max(Math.round((c / maxMonth) * 100), 10)}%` : 0 }}
                />
              ))}
            </span>
            <span className="wb-tl-year">{y}</span>
          </Link>
        );
      })}
    </div>
  );
}

export function WaybackCalendar({
  url,
  cal,
  year,
}: {
  url: string;
  cal: Cal;
  /** The year to show; null (or absent) = the latest year with captures. */
  year?: number | null;
}) {
  const latest = cal.years[cal.years.length - 1]?.year ?? new Date().getUTCFullYear();
  const selected = year && year >= 1990 && year <= 2200 ? year : latest;
  const shown = cal.years.find((y) => y.year === selected);
  const explainers = shown ? STATUS_LEGEND.filter((t) => yearTones(shown).has(t.key)) : [];
  return (
    <div className="wb-cal">
      <div className="wb-cal-head">
        Saved <b>{cal.total.toLocaleString('en-US')}</b> time{cal.total === 1 ? '' : 's'}
        {cal.first && cal.last ? (
          <>
            {' '}
            between <Link href={`/web/${cal.first}/${url}`}>{fmtDay(cal.first)}</Link> and{' '}
            <Link href={`/web/${cal.last}/${url}`}>{fmtDay(cal.last)}</Link>.
          </>
        ) : null}
      </div>

      {cal.years.length > 0 ? <Timeline years={cal.years} selected={selected} url={url} /> : null}

      <section id={`wb-year-${selected}`} className="wb-cal-year" aria-label={`Captures in ${selected}`}>
        <WaybackCalendarMonths year={selected} url={url} days={shown ? [...shown.days.values()] : []} />
      </section>

      <div className="wb-cal-legend">
        <span className="wb-lg">
          <b>{(shown?.total ?? 0).toLocaleString('en-US')}</b>&nbsp;in {selected}
        </span>
        <span className="wb-lg wb-lg-size" aria-hidden>
          <span className="wb-dot size-1 stat-ok" />
          <span className="wb-dot size-4 stat-ok" /> more captures that day
        </span>
        {explainers.map((t) => (
          <span key={t.key} className="wb-lg" aria-hidden>
            <span className={`wb-dot size-2 stat-${t.key}`} /> {t.label}
          </span>
        ))}
      </div>
    </div>
  );
}
