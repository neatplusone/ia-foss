'use client';

import { useEffect, useState } from 'react';

/**
 * A moment shown in the reader's own time, with UTC on hover.
 *
 * The page is made on the server, which does not know where the reader is, so it is first written
 * in UTC ("2026-12-22 17:21 UTC"); once the page runs in the browser it becomes the reader's time
 * with its zone ("2026-12-22 19:21 EET"), and the title keeps the UTC one. Always 24-hour.
 *
 * Not for the time of a web capture: that is part of the capture's address (20261222172100) and is
 * shown in UTC everywhere, as on the Wayback Machine.
 */
export function LocalTime({
  at,
  seconds = false,
  timeOnly = false,
}: {
  /** An RFC 3339 time, a Date, or `YYYY-MM-DD hh:mm[:ss]` meaning UTC. Nothing → nothing shown. */
  at: string | Date | null | undefined;
  seconds?: boolean;
  /** Only the time of day (the date is in the reader's day, so it is added when that differs). */
  timeOnly?: boolean;
}) {
  const date = toDate(at);
  const utc = date ? `${stamp(date, true, seconds, timeOnly)} UTC` : '';
  const [shown, setShown] = useState(utc);
  useEffect(() => {
    if (date) setShown(localStamp(date, seconds, timeOnly));
    // `at` is the input: a new Date object each render must not loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date?.getTime(), seconds, timeOnly]);
  if (!date) return null;
  return (
    <time dateTime={date.toISOString()} title={`${stamp(date, true, seconds, false)} UTC`}>
      {shown}
    </time>
  );
}

/** What LocalTime reads `at` as; null when it is not a time. */
export function toDate(at: string | Date | null | undefined): Date | null {
  if (!at) return null;
  if (at instanceof Date) return Number.isNaN(at.getTime()) ? null : at;
  const s = at.trim().replace(/ UTC$/, '');
  // `2026-12-22 17:21` / `2026-12-22T17:21:05` with no zone: UTC, the house format.
  const bare = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s);
  const d = new Date(bare ? `${s.replace(' ', 'T')}Z` : s);
  return Number.isNaN(d.getTime()) ? null : d;
}

const two = (n: number) => String(n).padStart(2, '0');

/** `YYYY-MM-DD hh:mm[:ss]` (or the time alone) of `d`, in UTC or in the browser's zone. */
export function stamp(d: Date, utc: boolean, seconds: boolean, timeOnly: boolean): string {
  const [y, mo, da, h, mi, se] = utc
    ? [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()]
    : [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()];
  const time = `${two(h)}:${two(mi)}${seconds ? `:${two(se)}` : ''}`;
  return timeOnly ? time : `${y}-${two(mo)}-${two(da)} ${time}`;
}

/** The reader's time with its zone's short name; a time alone gets its date when it is not today. */
export function localStamp(d: Date, seconds: boolean, timeOnly: boolean, now = new Date()): string {
  const sameDay = d.toDateString() === now.toDateString();
  const text = stamp(d, false, seconds, timeOnly && sameDay);
  const zone = zoneName(d);
  return zone ? `${text} ${zone}` : text;
}

function zoneName(d: Date): string {
  try {
    const part = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' })
      .formatToParts(d)
      .find((p) => p.type === 'timeZoneName');
    return part?.value ?? '';
  } catch {
    return '';
  }
}
