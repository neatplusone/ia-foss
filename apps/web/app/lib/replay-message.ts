/** What an archived page may tell the bar above it: "I am now showing this address, captured
 *  then". Everything else it sends is dropped. The page is untrusted, so the two values are
 *  checked here before anything is done with them (see docs/contract/replay-security.md §5). */
export interface ReplayLocation {
  timestamp: string;
  /** Absolute http(s) address, without a fragment. */
  url: string;
}

const MAX_URL = 2000;

export function replayLocationFrom(data: unknown): ReplayLocation | null {
  if (!data || typeof data !== 'object') return null;
  const m = data as Record<string, unknown>;
  if (m.wb_type !== 'load' && m.wb_type !== 'replace-url') return null;
  if (typeof m.ts !== 'string' || !/^\d{14}$/.test(m.ts)) return null;
  if (typeof m.url !== 'string' || m.url.length > MAX_URL) return null;
  let parsed: URL;
  try {
    parsed = new URL(m.url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  parsed.hash = '';
  return { timestamp: m.ts, url: parsed.href };
}

const MAX_TITLE = 200;
/** As long as one part of a tab's name gets on the other pages (`pageTitle`). */
const MAX_ADDRESS = 120;

/**
 * The archived page's own title, as it reports it next to its address. Untrusted like the rest:
 * only a string counts; line breaks, control characters and the marks that reverse the reading
 * direction are taken out, and it is cut to 200 characters. It is only ever shown as text, in the
 * name of the browser tab. Empty when the page has none.
 */
export function replayTitleFrom(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const title = (data as Record<string, unknown>).title;
  if (typeof title !== 'string') return '';
  return title
    .slice(0, 4 * MAX_TITLE)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE)
    .trim();
}

/** An archived address as a tab names it: no scheme, no closing slash (`example.com/a?b=1`). */
export function replayTitleAddress(url: string): string {
  let text = url.trim().replace(/^https?:\/+/i, '').replace(/\/$/, '');
  try {
    text = decodeURI(text);
  } catch {
    /* not valid percent-encoding: shown as it is */
  }
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > MAX_ADDRESS ? `${text.slice(0, MAX_ADDRESS - 3)}…` : text;
}

/**
 * The name of the browser tab over an archived page: the page's own title when it has one,
 * otherwise its address, then `rest` (the part every Wayback page of this site ends with). One
 * form for the page first opened and for every page reached by a link inside it.
 */
export function replayTabTitle(title: string, url: string, rest: string): string {
  return `${title || replayTitleAddress(url)} : ${rest}`;
}

/** The address of that capture on this site, as archive.org spells it: `/web/<when>/<address>`
 *  (`/web/<when>nr_/<address>` while pages are shown as sent). */
export function replayPath(at: ReplayLocation, asSent = false): string {
  return `/web/${at.timestamp}${asSent ? 'nr_' : ''}/${at.url}`;
}
