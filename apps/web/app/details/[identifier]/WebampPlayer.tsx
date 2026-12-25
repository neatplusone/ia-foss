'use client';

import { useEffect, useRef, useState } from 'react';
import type { PlayerTrack } from './AudioPlayer';

/**
 * A Webamp (in-browser Winamp) player for an audio item's tracks. The `webamp` package is large and
 * strictly browser-side, so it is DYNAMICALLY imported inside the effect — it never touches the
 * server bundle and is only fetched when the viewer actually switches to this player. The instance
 * renders into our own container (`renderInto`) and is disposed on unmount / track change.
 *
 * Layout as archive.org opens it: main, equalizer and playlist stacked on the left, the Milkdrop
 * visualizer open on the right (the `webamp/butterchurn` build bundles the visualizer and presets).
 * Webamp fetches tracks in CORS mode, so the download origin must allow the app origin to read
 * audio (see apps/api `routes/download.ts`).
 */
/** Winamp window grid: fixed 275×116 windows; resizable ones grow in 25×29 steps. */
const W = 275;
const H = 116;
const LAYOUT = {
  main: { position: { top: 0, left: 0 } },
  equalizer: { position: { top: H, left: 0 } },
  playlist: { position: { top: H * 2, left: 0 }, size: { extraHeight: 4, extraWidth: 0 } },
  milkdrop: { position: { top: 0, left: W }, size: { extraHeight: 12, extraWidth: 7 } },
};

export function WebampPlayer({ tracks }: { tracks: PlayerTrack[] }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    const host = hostRef.current;
    if (!host || tracks.length === 0) return;

    let instance: { dispose: () => void } | null = null;
    let cancelled = false;
    setStatus('loading');

    void (async () => {
      try {
        const { default: Webamp } = await import('webamp/butterchurn');
        if (cancelled) return;
        const webamp = new Webamp({
          initialTracks: tracks.map((t) => ({
            url: t.src,
            metaData: { title: t.label, artist: t.artist ?? '' },
          })),
          windowLayout: LAYOUT,
        });
        instance = webamp;
        await webamp.renderInto(host);
        if (cancelled) {
          webamp.dispose();
          instance = null;
          return;
        }
        setStatus('ready');
      } catch {
        if (!cancelled) setStatus('error');
      }
    })();

    return () => {
      cancelled = true;
      try {
        instance?.dispose();
      } catch {
        /* disposing a half-initialised instance is best-effort */
      }
    };
  }, [tracks]);

  return (
    <div className="webamp-wrap">
      {status === 'loading' && <p className="webamp-note">Loading Webamp…</p>}
      {status === 'error' && (
        <p className="webamp-note webamp-error">
          Webamp could not load. Switch back to the standard player above.
        </p>
      )}
      <div className="webamp-host" ref={hostRef} />
    </div>
  );
}
