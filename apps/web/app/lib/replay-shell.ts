/** What the bar above an archived page shows, worked out on the server: for the page itself and
 *  for `/api/web/replay-info`, which the bar asks when the visitor follows a link inside the
 *  archived page. SERVER ONLY (reads the capture index). */
import { removalRequestsEnabled } from './removal-requests';
import { pageTitle } from './page-title';
import { captureExportUrl, fetchCaptures, formatTs14, replayFrameSrc, type CdxRow } from './api';
import { bareFlags } from './wayback';
import type { CaptureFacts } from '../components/ReplayBar';

export interface ReplayShellData {
  /** The address without its scheme, as the calendar link takes it. */
  url: string;
  /** The capture being shown. */
  timestamp: string;
  original: string;
  /** Where the frame loads it from. */
  src: string;
  title: string;
  /** What the browser tab's name ends with after the page's own title or address:
   *  "Wayback Machine — <this archive's name>". */
  tabSuffix: string;
  facts: CaptureFacts;
  /** Shown as sent (`nr_`): a redirect that also sent a page shows that page. */
  asSent: boolean;
  /** Bytes of the page this capture sent along with its redirect; 0 when it is no such capture. */
  sentPage: number;
  /** A file browsers save instead of showing (an archive, a program, a video they cannot play):
   *  where to download it, and the name it had. null for a page, or a file that is shown. */
  file: { url: string; name: string } | null;
  total: number;
  /** First and last capture of this address, `YYYY-MM-DD`; null when there is none. */
  range: { first: string; last: string } | null;
  captures: { t: string; o: string }[];
}

/**
 * The captures of an address. A query arrives here taken apart into names and values, so
 * `?print` and `?print=` can no longer be told apart and both read `?print=`: when that finds
 * nothing, the other spelling is asked for.
 */
export async function fetchCapturesOf(url: string): ReturnType<typeof fetchCaptures> {
  const found = await fetchCaptures(url);
  const bare = bareFlags(url);
  if (found.error || found.rows.length > 0 || bare === url) return found;
  const other = await fetchCaptures(bare);
  return other.error || other.rows.length === 0 ? found : other;
}

function statusLabel(code: string): string {
  return code === '-' || code === '' ? 'revisit' : `HTTP ${code}`;
}
/** `YYYYMMDDhhmmss` -> `YYYY-MM-DD` (UTC), house date rule. */
function fmtDay(ts: string): string {
  return ts.length >= 8 ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}` : ts;
}

/** A redirect body at least this large is a page of the site, not a server's "moved" note
 *  (the web engine's sent_page.MIN_SENT_PAGE). */
export const MIN_SENT_PAGE = 1024;

/** Bytes of the page a redirect capture also sent, or 0. */
export function sentPageSize(row: CdxRow): number {
  const code = Number(row.statuscode);
  const size = /^\d+$/.test(row.size ?? '') ? Number(row.size) : 0;
  return code >= 300 && code < 400 && code !== 304 && size >= MIN_SENT_PAGE ? size : 0;
}

/** Types a browser shows in a page or a frame. Anything else it saves to disk, which a sandboxed
 *  frame is never allowed to start by itself. */
const SHOWN = [
  /^text\//,
  /^application\/(xhtml\+xml|xml|json|javascript|x-javascript|ecmascript|pdf|rss\+xml|atom\+xml)$/,
  /^image\/(?!tiff)/,
  /^audio\/(mpeg|mp3|mp4|aac|ogg|wav|x-wav|wave|webm|flac|x-flac)$/,
  /^video\/(mp4|webm|ogg)$/,
];

/** Whether a capture is a file browsers download rather than show: a successful answer of a
 *  known type outside {@link SHOWN}. An unknown type, a revisit, or any other status stays a page. */
export function isDownloadOnly(row: Pick<CdxRow, 'mimetype' | 'statuscode'>): boolean {
  const type = (row.mimetype ?? '').split(';')[0]!.trim().toLowerCase();
  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(type) || type === 'warc/revisit') return false;
  if (!/^2\d\d$/.test(row.statuscode)) return false;
  return !SHOWN.some((re) => re.test(type));
}

/** The name a file had: the last part of its address, or "download" when it has none. */
export function fileName(original: string): string {
  let path = original;
  try {
    path = new URL(original).pathname;
  } catch {
    path = original.split(/[?#]/)[0] ?? original;
  }
  const last = path.split('/').filter(Boolean).pop() ?? '';
  try {
    return decodeURIComponent(last) || 'download';
  } catch {
    return last || 'download';
  }
}

export function replayShellData(url: string, match: CdxRow, rows: CdxRow[], asSent = false): ReplayShellData {
  const ordered = [...rows]
    .filter((r) => /^\d{14}$/.test(r.timestamp))
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const total = ordered.length;
  const first = ordered[0];
  const last = ordered[ordered.length - 1];
  return {
    url,
    timestamp: match.timestamp,
    original: match.original,
    src: replayFrameSrc(match.timestamp, match.original, asSent),
    asSent,
    sentPage: sentPageSize(match),
    file: (() => {
      // shown as sent is a page; and without the download address there is nothing to offer
      const url = asSent || !isDownloadOnly(match) ? '' : captureExportUrl(match.timestamp, match.original);
      return url ? { url, name: fileName(match.original) } : null;
    })(),
    title: `Archived ${match.original} captured ${formatTs14(match.timestamp)} UTC`,
    tabSuffix: pageTitle('Wayback Machine'),
    total,
    range: first && last ? { first: fmtDay(first.timestamp), last: fmtDay(last.timestamp) } : null,
    captures: ordered.map((r) => ({ t: r.timestamp, o: r.original })),
    facts: {
      captured: formatTs14(match.timestamp),
      status: statusLabel(match.statuscode),
      type: match.mimetype,
      bytes: /^\d+$/.test(match.length) ? `${Number(match.length).toLocaleString('en-US')} B` : '—',
      url: match.original,
      exportUrl: captureExportUrl(match.timestamp, match.original),
      // a page with the pictures, styles and scripts it shows; a file that is not a page is whole
      packageUrl: /html/i.test(match.mimetype) ? captureExportUrl(match.timestamp, match.original, 'wacz_') : '',
      offlineUrl: /html/i.test(match.mimetype) ? captureExportUrl(match.timestamp, match.original, 'zip_') : '',
      removalUrl: removalRequestsEnabled() ? `/removal-request?url=${encodeURIComponent(match.original)}` : '',
      total,
      sha256: /^[0-9a-f]{64}$/.test(match.sha256) ? match.sha256 : '',
      sha1: /^[A-Z2-7]{32}$/.test(match.digest) ? match.digest : '',
      origin:
        match.source === 'native'
          ? 'Saved from the live web by this archive'
          : match.source === 'backfill'
            ? 'Copied from the Internet Archive’s Wayback Machine'
            : match.source.startsWith('import_')
              ? 'Imported from a file by this archive’s staff'
              : '',
    },
  };
}
