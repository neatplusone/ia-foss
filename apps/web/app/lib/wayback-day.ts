/** The capture calendar's day popup (archive.org parity): pure text, link and placement helpers.
 *  No I/O and no DOM, so all of it is unit-tested. Every date and time here is UTC, read straight
 *  from the 14-digit capture timestamp — nothing is converted to the reader's time zone. */

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** `YYYY-MM-DD` → its parts, or null when it is not a date of that shape. */
function parts(date: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  return { y: Number(m[1]), m: month, d: Number(m[3]) };
}

/** The popup heading, in capitals as archive.org prints it: `2026-11-18` → `NOVEMBER 18, 2026`. */
export function dayHeading(date: string): string {
  const p = parts(date);
  return p ? `${MONTH_NAMES[p.m - 1]!.toUpperCase()} ${p.d}, ${p.y}` : date;
}

/** `1 snapshot` / `3 snapshots` / `1,204 snapshots`. */
export function snapshotCount(n: number): string {
  return `${n.toLocaleString('en-US')} snapshot${n === 1 ? '' : 's'}`;
}

/** What a screen reader says for a day: `18 November 2026, 3 snapshots`. */
export function dayLabel(date: string, count: number): string {
  const p = parts(date);
  const day = p ? `${p.d} ${MONTH_NAMES[p.m - 1]} ${p.y}` : date;
  return `${day}, ${snapshotCount(count)}`;
}

/** The time of one capture, 24-hour UTC: `20250228233959` → `23:39:59`. */
export function captureTime(ts14: string): string {
  if (!/^\d{14}$/.test(ts14)) return ts14;
  return `${ts14.slice(8, 10)}:${ts14.slice(10, 12)}:${ts14.slice(12, 14)}`;
}

/** The address of one capture: `/web/{14-digit timestamp}/{url}`.
 *
 *  The URL stays readable (slashes, colons, `&`, `=` are left alone), but the characters that
 *  would change what the address means are escaped: `?` (the browser would cut the captured
 *  page's own query string off the path), `#` (it would become a fragment and never be sent),
 *  `%` (the page decodes each path segment once, so a literal percent sign must survive that),
 *  and whitespace/control characters. */
export function captureHref(ts14: string, url: string): string {
  const safe = url.replace(/[%?#\\\s\u0000-\u001f\u007f]/g, (c) => encodeURIComponent(c));
  return `/web/${ts14}/${safe}`;
}

/** Marker colour for an HTTP status, as on archive.org's calendar: 2xx blue, 3xx green,
 *  4xx orange, 5xx red; a revisit record (`-`) is slate. */
export type StatusTone = 'ok' | 'redir' | 'notfound' | 'error' | 'rev';

export function statusTone(code: string): StatusTone {
  if (code === '-' || code === '') return 'rev';
  if (code.startsWith('2')) return 'ok';
  if (code.startsWith('3')) return 'redir';
  if (code.startsWith('4')) return 'notfound';
  if (code.startsWith('5')) return 'error';
  return 'rev';
}

/** The words that go with a non-blue marker; null for an ordinary (2xx) capture. */
export function statusNote(code: string): string | null {
  switch (statusTone(code)) {
    case 'ok':
      return null;
    case 'redir':
      return `redirect (${code})`;
    case 'notfound':
      return `not found (${code})`;
    case 'error':
      return `server error (${code})`;
    default:
      return code === '-' || code === '' ? 'unchanged since an earlier capture' : `status ${code}`;
  }
}

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PopupPlacement {
  /** Which side of the day the popup sits on. */
  side: 'below' | 'above';
  /** Popup's left edge, in px, measured from the day's own left edge. */
  left: number;
  /** Where the arrow's centre sits along the popup's edge, in px from the popup's left. */
  arrowLeft: number;
  /** The most height the popup may take on that side (its list scrolls beyond this). */
  maxHeight: number;
}

/** Where the day popup goes. Below the day and centred on it by default; above when it does not
 *  fit below and there is more room above; pushed sideways to stay `margin` px inside the
 *  viewport, with the arrow still pointing at the day. All boxes are in viewport coordinates. */
export function placePopup(
  anchor: Box,
  popup: { width: number; height: number },
  viewport: { width: number; height: number },
  opts: { gap?: number; margin?: number; arrowInset?: number; minHeight?: number } = {},
): PopupPlacement {
  const gap = opts.gap ?? 10;
  const margin = opts.margin ?? 8;
  const arrowInset = opts.arrowInset ?? 14;
  const minHeight = opts.minHeight ?? 120;

  const centre = anchor.left + anchor.width / 2;
  const maxLeft = viewport.width - margin - popup.width;
  // A popup wider than the viewport pins to the left margin (the CSS caps its width anyway).
  const left = maxLeft < margin ? margin : Math.min(Math.max(centre - popup.width / 2, margin), maxLeft);

  const roomBelow = viewport.height - (anchor.top + anchor.height) - gap - margin;
  const roomAbove = anchor.top - gap - margin;
  const side: 'below' | 'above' = popup.height <= roomBelow || roomBelow >= roomAbove ? 'below' : 'above';
  const room = side === 'below' ? roomBelow : roomAbove;

  const arrowMax = Math.max(arrowInset, popup.width - arrowInset);
  const arrowLeft = Math.min(Math.max(centre - left, arrowInset), arrowMax);

  return {
    side,
    left: Math.round(left - anchor.left),
    arrowLeft: Math.round(arrowLeft),
    maxHeight: Math.max(minHeight, Math.floor(room)),
  };
}
