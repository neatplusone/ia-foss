import type { CdxRow } from '../lib/api';
import { replayShellData } from '../lib/replay-shell';
import { ReplayShell } from './ReplayShell';

/** A-S4 — our own branded replay frame shell (CONTRACT §3 / replay-security §3).
 *
 *  The shell HTML and banner are served from the APP origin (trusted); the archived document is
 *  loaded in a SANDBOXED <iframe> whose `src` points at the REPLAY origin (the pywb `mp_` rewritten
 *  content). In production those are three distinct registrable sites (§5); in single-host dev the
 *  replay origin is the local pywb process (allowed dev profile). The banner DOM lives OUTSIDE the
 *  iframe, so hostile archived JS can never read or forge it. Replay is a full-viewport takeover
 *  (archive.org parity): only this banner at the top, the archived page fills the rest.
 *
 *  Security notes:
 *  - `sandbox` deliberately OMITS `allow-same-origin`, forcing the framed document into an opaque
 *    origin: archived JS can't touch replay-origin cookies/storage or reach this parent frame.
 *    `allow-scripts` is required for faithful replay; the two together are only dangerous WITH
 *    `allow-same-origin`, which we never grant.
 *  - The framed page tells the bar where it is (pywb's own "load" message), so the bar and the
 *    browser's address follow links clicked inside it. The bar checks who is speaking and uses
 *    only an address and a capture time; nothing is sent into the frame (see ReplayShell).
 *  - The strict three-origin CSP (`frame-src` the replay site, etc.) is applied at the edge in
 *    production (A-S6 / Caddy); this component only builds the shell.
 */

export function ReplayFrame({
  url,
  match,
  rows,
  asSent = false,
}: {
  /** The requested URL (scheme stripped), used for the calendar link. */
  url: string;
  /** The capture actually being replayed (nearest to the requested timestamp). */
  match: CdxRow;
  /** Every capture of this URL, for the prev/next walk and the total count. */
  rows: CdxRow[];
  /** Show a redirect that also sent a page as that page (`nr_`). */
  asSent?: boolean;
}) {
  const shell = replayShellData(url, match, rows, asSent);
  // A new key per capture opened from the bar or the address: the frame loads that capture afresh.
  return <ReplayShell key={shell.src} initial={shell} />;
}
