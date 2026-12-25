'use client';

import {
  type ComponentType,
  type ReactEventHandler,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { videoClock, type ResolvedVideoTrack } from './video';
import type { VideoStageProps } from './VideoStage';

/** One playlist row, with every address already resolved by the page (server side). */
export type TheaterTrack = ResolvedVideoTrack;

/** archive.org selects a file with `/details/{id}/{file}`; here it is `?file={file}` (see `[...file]`). */
const FILE_PARAM = 'file';

/**
 * The video item's theater (archive.org layout): the player, 16:9 and centred on black, with the
 * item's videos listed underneath — one numbered row per video, the current one outlined.
 *
 * The player is Video.js 10 (see VideoStage); this component owns which video is selected. The
 * library and its stylesheet are a separate chunk, fetched in the browser only on pages that show a
 * video. Until it arrives the stage is the same 16:9 box showing the poster, so nothing jumps; if it
 * cannot be fetched at all, the box becomes the browser's own player rather than a dead picture.
 *
 * Nothing is fetched until the viewer presses play (`preload="none"`), and nothing plays on page
 * load. Choosing a row, or one video ending with another after it, does start playback — both
 * follow from the viewer's own action, as in the audio player.
 */
/** Rows per column and per page of the list (archive.org: two columns of eight). */
const VT_COL = 8;
const VT_PAGE = 16;
/** Beyond this many pages the dots would be a wall of their own: a count is shown instead. */
const VT_MAX_DOTS = 60;

export function VideoTheater({
  tracks,
  initial = 0,
}: {
  tracks: TheaterTrack[];
  /** Row to open with (from the request's `?file=`), so server and first client render agree. */
  initial?: number;
}) {
  const last = tracks.length - 1;
  const [current, setCurrent] = useState(Math.min(Math.max(0, initial), Math.max(0, last)));
  /** Durations read from the video itself once it loads, by row (seconds). */
  // The list shows one page at a time; it follows the video that is playing.
  const [page, setPage] = useState(Math.floor(current / VT_PAGE));
  useEffect(() => setPage(Math.floor(current / VT_PAGE)), [current]);
  const pages = Math.ceil(tracks.length / VT_PAGE);
  const pageTracks = tracks.slice(page * VT_PAGE, (page + 1) * VT_PAGE);
  const [measured, setMeasured] = useState<Record<number, number>>({});
  /** Rows whose poster image failed to load: they fall back to a plain black stage. */
  const [noPoster, setNoPoster] = useState<Record<number, true>>({});
  /**
   * Rows none of whose files this browser could play. A media element tries its `<source>`s in
   * order and reports a failure on each one, never on itself — so the last one failing means all
   * did, and without this the player would wait for ever.
   */
  const [unplayable, setUnplayable] = useState<Record<number, true>>({});
  /** The Video.js stage once its chunk has loaded; 'failed' = it could not be fetched. */
  const [Stage, setStage] = useState<ComponentType<VideoStageProps> | 'failed' | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  /** The row whose sources the element currently holds. */
  const loaded = useRef(current);
  /** Only play after a deliberate selection or advance — never on the initial mount. */
  const playNext = useRef(false);

  useEffect(() => {
    let gone = false;
    import('./VideoStage').then(
      (m) => {
        if (!gone) setStage(() => m.VideoStage);
      },
      () => {
        if (!gone) setStage('failed');
      },
    );
    return () => {
      gone = true;
    };
  }, []);

  // The row changed: React has swapped the <source> children, which a media element ignores until
  // told to load again. Loading also brings the poster back (the skin follows the element's state).
  useEffect(() => {
    const el = videoRef.current;
    if (loaded.current === current) return;
    loaded.current = current;
    // Keep the address in step, so copying it links to the video on screen.
    const track = tracks[current];
    if (track) {
      const url = new URL(window.location.href);
      url.searchParams.set(FILE_PARAM, track.name);
      window.history.replaceState(null, '', url);
    }
    // Not there yet (the player is still on its way): it will mount with these sources.
    if (!el) return;
    el.load();
    if (playNext.current) {
      void el.play().catch(() => {
        /* a refused play() just leaves the video paused on its poster. */
      });
    }
    // `tracks` is the page's own list and does not change while the page is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  const select = useCallback(
    (i: number) => {
      if (!tracks[i]) return;
      playNext.current = true;
      if (i === current) {
        void videoRef.current?.play().catch(() => {});
        return;
      }
      setCurrent(i);
    },
    [current, tracks],
  );

  if (tracks.length === 0) return null;
  const active = tracks[current]!;
  const poster = noPoster[current] ? undefined : active.poster;

  const onDurationChange: ReactEventHandler<HTMLVideoElement> = (e) => {
    const d = e.currentTarget.duration;
    const row = loaded.current;
    if (Number.isFinite(d) && d > 0) setMeasured((m) => ({ ...m, [row]: d }));
  };
  const onEnded = () => {
    if (current < last) {
      playNext.current = true;
      setCurrent(current + 1);
    }
  };

  const lastSourceFailed = () => {
    const row = loaded.current;
    videoRef.current?.pause();
    setUnplayable((u) => ({ ...u, [row]: true }));
  };

  const durationOf = (i: number): string => videoClock(tracks[i]!.length) || videoClock(measured[i]);

  return (
    <div className="video-theater">
      <div className="vt-stage">
        {typeof Stage === 'function' ? (
          <Stage
            sources={active.sources}
            poster={poster}
            videoRef={videoRef}
            onPosterError={() => setNoPoster((p) => ({ ...p, [current]: true }))}
            onDurationChange={onDurationChange}
            onEnded={onEnded}
            onUnplayable={lastSourceFailed}
          />
        ) : (
          // Before the player arrives: a still. Without it (Stage === 'failed'): the browser's player.
          <video
            key={Stage === 'failed' ? 'plain' : 'still'}
            ref={Stage === 'failed' ? videoRef : undefined}
            className="vt-skin vt-plain"
            controls={Stage === 'failed'}
            playsInline
            preload="none"
            poster={poster}
            onDurationChange={onDurationChange}
            onEnded={onEnded}
          >
            {active.sources.map((s, i) => (
              <source
                key={s.src}
                src={s.src}
                type={s.type}
                onError={i === active.sources.length - 1 ? lastSourceFailed : undefined}
              />
            ))}
            Your browser does not support video playback.
          </video>
        )}
        {unplayable[current] && (
          <p className="vt-message" role="status">
            This video cannot be played in this browser. You can still download it from this page.
          </p>
        )}
      </div>

      {tracks.length > 1 && (
        <div className="vt-pager">
          {pages > 1 && (
            <button
              type="button"
              className="vt-page-arrow"
              aria-label="Previous videos"
              disabled={page === 0}
              onClick={() => setPage(page - 1)}
            >
              ‹
            </button>
          )}
          {/* archive.org: 16 to a page, two columns of 8 read top to bottom, left then right. */}
          <ol
            className="track-list vt-list"
            data-cols={pageTracks.length > VT_COL ? 'double' : 'single'}
            style={{ gridTemplateRows: `repeat(${Math.min(VT_COL, pageTracks.length)}, auto)` }}
            aria-label={pages > 1 ? `Videos in this item, page ${page + 1} of ${pages}` : 'Videos in this item'}
          >
            {pageTracks.map((t, k) => {
              const i = page * VT_PAGE + k;
              const dur = durationOf(i);
              return (
                <li key={t.name}>
                  <button
                    type="button"
                    className="track-row"
                    aria-current={i === current ? 'true' : undefined}
                    onClick={() => select(i)}
                  >
                    <span className="track-num">{i + 1}</span>
                    <span className="track-label">{t.label}</span>
                    {dur && <span className="track-dur">{dur}</span>}
                  </button>
                </li>
              );
            })}
          </ol>
          {pages > 1 && (
            <button
              type="button"
              className="vt-page-arrow"
              aria-label="More videos"
              disabled={page >= pages - 1}
              onClick={() => setPage(page + 1)}
            >
              ›
            </button>
          )}
          {pages > 1 && pages <= VT_MAX_DOTS && (
            <div className="vt-dots">
              {Array.from({ length: pages }, (_, n) => (
                <button
                  key={n}
                  type="button"
                  className="vt-dot"
                  aria-label={`Videos ${n * VT_PAGE + 1} to ${Math.min(tracks.length, (n + 1) * VT_PAGE)}`}
                  aria-current={n === page ? 'true' : undefined}
                  onClick={() => setPage(n)}
                />
              ))}
            </div>
          )}
          {pages > VT_MAX_DOTS && (
            <p className="vt-pagecount">
              {page * VT_PAGE + 1} to {Math.min(tracks.length, (page + 1) * VT_PAGE)} of {tracks.length}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
