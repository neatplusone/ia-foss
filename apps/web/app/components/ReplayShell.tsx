'use client';

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ReplayAddressBar } from './ReplayAddressBar';
import { ReplayBar } from './ReplayBar';
import { ReplayNav } from './ReplayNav';
import { ReplaySandboxFrame } from './ReplaySandboxFrame';
import {
  replayLocationFrom,
  replayPath,
  replayTabTitle,
  replayTitleFrom,
  type ReplayLocation,
} from '../lib/replay-message';
import type { ReplayShellData } from '../lib/replay-shell';

/** `/save/<address>`: Save Page Now with the address filled in. */
function savePath(url: string): string {
  return `/save/${url.split('/').map((part, i) => (i < 3 ? part : encodeURIComponent(part))).join('/')}`;
}

function kb(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

/** The bar for an address with nothing to describe: not held here, or not looked up. */
function unknownShell(was: ReplayShellData, url: string, status: string): ReplayShellData {
  return {
    ...was,
    url: url.replace(/^https?:\/+/i, ''),
    original: url,
    title: `Archived page ${url}`,
    total: 0,
    range: null,
    captures: [],
    file: null,
    facts: {
      captured: '—', status, type: '—', bytes: '—', url,
      exportUrl: '', packageUrl: '', offlineUrl: '', removalUrl: '', total: 0, sha256: '', sha1: '', origin: '',
    },
  };
}

/**
 * The bar above an archived page, and the page in its frame. When the visitor follows a link
 * inside the archived page, the page says where it now is and the bar follows: the address field,
 * the address in the browser (so a reload or a shared link opens the same capture), the capture
 * count, the timeline and "About this capture".
 *
 * SECURITY (replay-security §5): the framed page is untrusted. A message counts only when it
 * comes from OUR frame's window and from an opaque origin (the frame is always sandboxed without
 * allow-same-origin, so its origin reads "null"), and only its address and capture time are used,
 * after `replayLocationFrom` has checked them. They choose which capture this bar DESCRIBES and
 * nothing else: no app action can be reached from here, and nothing is ever sent into the frame.
 * The page's own title is taken too (`replayTitleFrom`: a string, cleaned and cut short) and goes
 * nowhere but into the name of the browser tab, as text, ahead of this site's own words.
 * The frame is not reloaded when the bar follows it.
 */
/**
 * A capture that is a file browsers save rather than show (a .rar, a program, an .avi): opened
 * directly, the Wayback Machine hands it over as a download. A framed page may not start one, so
 * instead of an empty frame the file is described here and downloaded once, from the download
 * address (sent as an attachment: the visitor stays on this page), with a button to do it again.
 */
function ReplayFile({ file, facts }: { file: { url: string; name: string }; facts: ReplayShellData['facts'] }) {
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    window.location.assign(file.url);
  }, [file.url]);
  return (
    <div className="wb-replay-file">
      <p className="wb-replay-file-name">{file.name}</p>
      <p className="wb-replay-file-facts">
        {facts.type} · {facts.bytes} · captured {facts.captured} UTC
      </p>
      <p>This is a file, not a page: it is downloaded rather than shown. The download should have started.</p>
      <p>
        <a className="btn btn-primary" href={file.url} download={file.name}>
          Download {file.name}
        </a>
      </p>
    </div>
  );
}

/** The bar follows the frame at most this often, however many notes the page sends. */
const FOLLOW_EVERY_MS = 400;

export function ReplayShell({ initial }: { initial: ReplayShellData }) {
  const [shell, setShell] = useState(initial);
  const [address, setAddress] = useState(initial.original);
  /** The address the visitor was led to that this archive never saved, or '' when there is none. */
  const [missing, setMissing] = useState('');
  /** Bytes of the page the opened capture sent along with its redirect (0: none, or the visitor
   *  has moved on): the notice above the page says so. */
  const [sent, setSent] = useState(initial.sentPage);
  /** How many times the frame has moved to another capture since it was opened. */
  const moves = useRef(0);
  /** Raised to load the frame afresh at the address the page was opened at. */
  const [reloads, setReloads] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);
  const at = useRef<ReplayLocation>({ timestamp: initial.timestamp, url: initial.original });
  /** The browser address this bar last wrote, or null while it has written none. */
  const wrote = useRef<string | null>(null);
  /** The tab name this bar last set, or null while it has set none. */
  const named = useRef<string | null>(null);
  const pathname = usePathname();
  const search = useSearchParams().toString();

  // The app moved by itself (a link in the bar, Back) to an address the bar did not write, and
  // this component was kept: that address is the capture the page was opened at, so show it again.
  useEffect(() => {
    if (wrote.current === null) return;
    if (window.location.pathname + window.location.search === wrote.current) {
      // Still the page the bar followed to: if the app redrew the tab's name, put ours back.
      if (named.current !== null && document.title !== named.current) document.title = named.current;
      return;
    }
    wrote.current = null;
    named.current = null;
    at.current = { timestamp: initial.timestamp, url: initial.original };
    setShell(initial);
    setAddress(initial.original);
    setMissing('');
    setSent(initial.sentPage);
    moves.current = 0;
    setReloads((n) => n + 1);
  }, [pathname, search, initial]);

  useEffect(() => {
    let waiting: { at: ReplayLocation; title: string } | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = 0;

    // The tab's name: "<the page's title, or its address> : Wayback Machine — …", the same for the
    // page first opened and for every page reached from it.
    function name(now: ReplayLocation, title: string) {
      named.current = replayTabTitle(title, now.url, initial.tabSuffix);
      if (document.title !== named.current) document.title = named.current;
    }

    function follow(now: ReplayLocation, title: string) {
      last = Date.now();
      if (now.timestamp === at.current.timestamp && now.url === at.current.url) {
        name(now, title);
        return;
      }
      at.current = now;
      setAddress(now.url);
      setMissing('');
      // Followed, the redirect is the first move (to where it led): the notice stays for that
      // page. Shown as sent, the page is the capture itself: any move leaves it.
      moves.current += 1;
      if (moves.current > (initial.asSent ? 0 : 1)) setSent(0);
      try {
        window.history.replaceState(window.history.state, '', replayPath(now, initial.asSent));
        wrote.current = window.location.pathname + window.location.search;
      } catch {
        /* an address the browser will not take: the bar still follows */
      }
      name(now, title);
      const query = new URLSearchParams({ ts: now.timestamp, url: now.url });
      fetch(`/api/web/replay-info?${query}`, { cache: 'no-store' })
        .then((res) => (res.ok || res.status === 404 ? res.json() : null))
        .then((data: { ok?: boolean; shell?: ReplayShellData } | null) => {
          // Only if the visitor has not moved on in the meantime.
          if (at.current !== now) return;
          if (data?.ok && data.shell) {
            setShell(data.shell);
            return;
          }
          // A link to an address that was never saved, or no answer: the bar says so instead of
          // going on describing the page before it. Never saved: offer to save it now.
          setShell((was) => unknownShell(was, now.url, data ? 'Not in this archive' : 'Could not be looked up just now'));
          if (data) setMissing(now.url);
        })
        .catch(() => {
          if (at.current === now) setShell((was) => unknownShell(was, now.url, 'Could not be looked up just now'));
        });
    }

    function onMessage(e: MessageEvent) {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      if (e.origin !== 'null') return;
      const now = replayLocationFrom(e.data);
      if (!now) return;
      // Only the latest note counts, and the bar moves at most once per interval: a page cannot
      // make this window look things up, or rewrite its address, in a tight loop.
      waiting = { at: now, title: replayTitleFrom(e.data) };
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        const next = waiting;
        waiting = null;
        if (next) follow(next.at, next.title);
      }, Math.max(0, last + FOLLOW_EVERY_MS - Date.now()));
    }
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      if (timer) clearTimeout(timer);
    };
  }, []);

  return (
    <div className="wb-replay">
      <ReplayBar facts={shell.facts}>
        <div className="wb-rb-brand">
          <Link href="/web" className="wayback-wordmark small" title="Wayback Machine home">
            <span className="wb">Wayback</span>
            <span className="mc">Machine</span>
          </Link>
          <Link className="wb-rb-captures" href={`/web/*/${shell.url}`} title="Capture calendar">
            {shell.total.toLocaleString('en-US')} capture{shell.total === 1 ? '' : 's'}
          </Link>
          {shell.range ? (
            <span className="wb-rb-range">
              {shell.range.first} – {shell.range.last}
            </span>
          ) : null}
        </div>

        <div className="wb-rb-addr">
          <ReplayAddressBar key={address} initial={address} />
        </div>

        <ReplayNav key={`${shell.timestamp} ${shell.original}`} captures={shell.captures} current={shell.timestamp} />
      </ReplayBar>

      {missing ? (
        <div className="wb-rb-missing" role="status">
          <span>
            This archive has no copy of <b>{missing.replace(/^https?:\/+/i, '')}</b>.
          </span>
          {/* The address is the frame's word, checked by replayLocationFrom (http or https, no
              sign-in part, bounded). It only fills in the Save Page Now form; nothing is fetched
              until the visitor presses Save there. */}
          <Link className="btn btn-primary" href={savePath(missing)}>
            Save this page now
          </Link>
        </div>
      ) : null}

      {sent > 0 ? (
        <div className="wb-rb-missing wb-rb-sent" role="status">
          {initial.asSent ? (
            <>
              <span>
                This is the page <b>{initial.url}</b> sent along with a redirect ({kb(sent)}). Browsers
                follow the redirect and never show it.
              </span>
              <Link className="btn" href={`/web/${initial.timestamp}/${initial.original}`}>
                Follow the redirect
              </Link>
            </>
          ) : (
            <>
              <span>
                <b>{initial.url}</b> answered with a redirect, but also sent a page of its own (
                {kb(sent)}) that browsers never show.
              </span>
              <Link className="btn btn-primary" href={`/web/${initial.timestamp}nr_/${initial.original}`}>
                Show the page it sent
              </Link>
            </>
          )}
        </div>
      ) : null}

      {initial.file ? (
        <ReplayFile key={reloads} file={initial.file} facts={initial.facts} />
      ) : (
        /* Always the address the page was opened at: following the visitor must not reload it. */
        <ReplaySandboxFrame key={reloads} src={initial.src} title={shell.title} frameRef={frame} />
      )}
    </div>
  );
}
