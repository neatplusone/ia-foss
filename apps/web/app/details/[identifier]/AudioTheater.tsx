'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, CornerRightDown, Speaker, X } from 'lucide-react';
import { AudioPlayer, type PlayerTrack } from './AudioPlayer';
import { WebampPlayer } from './WebampPlayer';

/** archive.org's own query flag for the Webamp skin: `/details/{id}?webamp=default`. */
const WEBAMP_PARAM = 'webamp';

function urlHasWebamp(): boolean {
  return new URLSearchParams(window.location.search).has(WEBAMP_PARAM);
}

/** An address inside a CSS `url("…")`: nothing in it can end the string or the function. */
function cssUrl(src: string): string {
  return src.replace(/["\\\n\r\f()]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

/**
 * The audio item's theater (archive.org layout): the item's cover image on the left when it has one,
 * and on the right the "Play from: Player | Webamp" switch over the playlist player.
 *
 * Webamp is a MODE OF THE URL, as on archive.org: `?webamp=default` replaces the whole theater with
 * the Winamp windows and a close (X) button; closing drops the parameter. archive.org reloads the
 * page for this — here the address is changed with the History API, so nothing reloads, and
 * Back/Forward and a shared link all land in the right mode. Webamp is heavy and only loaded when
 * chosen (see WebampPlayer), so the default path pays nothing for it.
 */
export function AudioTheater({
  tracks,
  covers = [],
  title,
  initialWebamp = false,
}: {
  tracks: PlayerTrack[];
  /** The item's own pictures (album art, back cover, booklet), in order; the first is the cover. */
  covers?: { src: string; name: string }[];
  title?: string;
  /** Whether the request URL carried `?webamp=…` (so server and first client render agree). */
  initialWebamp?: boolean;
}) {
  const [webamp, setWebamp] = useState(initialWebamp);
  // A picture that fails to load just disappears; with none left the plain audio tile stands in.
  const [broken, setBroken] = useState<string[]>([]);
  const shown = covers.filter((c) => !broken.includes(c.src));
  const cover = shown[0]?.src;
  const coverOk = shown.length > 0;
  // Several pictures: they stand one under another and the visitor scrolls through them, as in
  // archive.org's player; the line below says which one is in view.
  const strip = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(0);
  // "See more" ends at the right edge of the picture in view, as on archive.org; a picture narrower
  // than its column is centred, so the line above it is given that picture's width.
  const [fit, setFit] = useState<number>();
  const measure = useCallback((index: number) => {
    const img = strip.current?.children[index]?.querySelector('img');
    const width = img?.clientWidth;
    setFit(width && width > 0 ? width : undefined);
  }, []);
  const step = useCallback((to: number) => {
    const el = strip.current;
    if (!el) return;
    const target = el.children[to] as HTMLElement | undefined;
    if (target) el.scrollTo({ top: target.offsetTop - el.offsetTop, behavior: 'smooth' });
  }, []);
  const onScroll = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    const mid = el.scrollTop + el.clientHeight / 2;
    let now = 0;
    for (let i = 0; i < el.children.length; i++) {
      if ((el.children[i] as HTMLElement).offsetTop - el.offsetTop <= mid) now = i;
    }
    setAt(now);
    measure(now);
  }, [measure]);
  // The picture's size follows the window's.
  useEffect(() => {
    const el = strip.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(() => onScroll());
    watch.observe(el);
    return () => watch.disconnect();
  }, [onScroll, webamp, shown.length]);

  // Back / Forward between the two modes.
  useEffect(() => {
    const sync = () => setWebamp(urlHasWebamp());
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  const go = useCallback((on: boolean) => {
    const url = new URL(window.location.href);
    if (on) url.searchParams.set(WEBAMP_PARAM, 'default');
    else url.searchParams.delete(WEBAMP_PARAM);
    window.history.pushState(null, '', url);
    setWebamp(on);
  }, []);

  if (webamp) {
    return (
      <div className="audio-theater" data-webamp>
        <button
          type="button"
          className="webamp-exit"
          onClick={() => go(false)}
          aria-label="Exit Webamp skin"
          data-tip="Exit Webamp skin"
        >
          <X size={26} aria-hidden />
        </button>
        <WebampPlayer tracks={tracks} />
      </div>
    );
  }

  return (
    <div className="audio-theater" data-cover>
      {/* The band takes its colour from the cover: the picture itself, blurred past recognition,
          fading to black. Nothing is read from the picture, so it works wherever it is served from. */}
      {cover && (
        <div className="audio-tint" aria-hidden>
          <div style={{ backgroundImage: `url("${cssUrl(cover)}")` }} />
        </div>
      )}
      {coverOk && (
        <div className="audio-cover" data-many={shown.length > 1 || undefined}>
          {shown.length > 1 && (
            <div className="audio-cover-head" style={fit ? { width: fit } : undefined}>
              <button
                type="button"
                className="audio-cover-more"
                onClick={() => step(at >= shown.length - 1 ? 0 : at + 1)}
                title="This item has more pictures"
              >
                See more <CornerRightDown size={14} aria-hidden />
              </button>
            </div>
          )}
          <div className="audio-cover-strip" ref={strip} onScroll={onScroll} tabIndex={shown.length > 1 ? 0 : undefined}>
            {shown.map((c, i) => (
              <a key={c.src} href={c.src} target="_blank" rel="noopener" title="Open the picture">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={c.src}
                  alt={i === 0 ? (title ? `${title} — cover` : 'Cover') : c.name}
                  loading={i === 0 ? undefined : 'lazy'}
                  onLoad={() => onScroll()}
                  onError={() => setBroken((all) => (all.includes(c.src) ? all : [...all, c.src]))}
                />
              </a>
            ))}
          </div>
          {shown.length > 1 && (
            <div className="audio-cover-nav">
              <button type="button" onClick={() => step(Math.max(0, at - 1))} disabled={at === 0} aria-label="Previous picture">
                <ChevronUp size={18} aria-hidden />
              </button>
              <span>
                {at + 1} of {shown.length}
              </span>
              <button
                type="button"
                onClick={() => step(Math.min(shown.length - 1, at + 1))}
                disabled={at >= shown.length - 1}
                aria-label="Next picture"
              >
                <ChevronDown size={18} aria-hidden />
              </button>
            </div>
          )}
        </div>
      )}

      {!coverOk && (
        // No picture of its own: the plain tile archive.org shows for such an item.
        <div className="audio-cover" data-none aria-hidden>
          <span className="audio-tile">
            <Speaker size={150} strokeWidth={1.25} />
          </span>
        </div>
      )}

      <div className="audio-main">
        <div className="play-from" role="group" aria-label="Choose a player">
          <span className="play-from-label">Play from:</span>
          <span className="play-from-switch">
            <button type="button" className="active" aria-pressed>
              Player
            </button>
            <button type="button" aria-pressed={false} onClick={() => go(true)}>
              Webamp
            </button>
          </span>
        </div>

        <AudioPlayer tracks={tracks} />
      </div>
    </div>
  );
}
