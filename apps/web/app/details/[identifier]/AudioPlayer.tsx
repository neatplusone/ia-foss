'use client';

import { type CSSProperties, useCallback, useEffect, useRef, useState } from 'react';
import {
  Airplay,
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
  RotateCcw,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { clockRounded, formatDuration } from './audio';
import { PlayerSettingsMenu } from './PlayerSettingsMenu';
import { useRemotePlayback } from './useRemotePlayback';

export interface PlayerTrack {
  /** Download-origin URL for the audio bytes. */
  src: string;
  /** Display label (title or prettified filename). */
  label: string;
  /** Raw `length`, formatted for display when present. */
  length?: string;
  /** Who performs it; shown in italics after the label, as archive.org's track list does. */
  artist?: string;
  /** Download-origin URL of the track's waveform picture, drawn across the seek bar. */
  waveform?: string;
}

/** Tracks per column / per page of the track list (archive.org shows 8 rows × 2 columns). */
const ROWS = 8;
const PER_PAGE = ROWS * 2;

/** How many tracks have their duration read at once when the item's files do not state it. */
const PROBES_AT_ONCE = 4;

/** Clock readout for the control bar: zero-padded `mm:ss` (or `h:mm:ss`), like archive.org's. */
function clock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * The archive.org-style playlist player: a dark control bar (play/pause, back 10 s, mute + volume,
 * previous / next track, play on another device, the ⋮ menu of playback speeds, elapsed / total,
 * scrubber) driving ONE hidden `<audio>` element, over a
 * two-column track list that pages 16 tracks at a time, outlines the current track and shows each
 * track's duration. No external player library. When the item has a waveform picture for the
 * track, the scrubber lies over it: white where the track is still to come, grey where it has played.
 *
 * Durations: a track whose file states its `length` shows it at once. Only for a track without one
 * do we read it from the file itself (a detached `<audio preload="metadata">`, a few at a time), and
 * only for the visible page. Either way it prints rounded to the nearest second, as archive.org's
 * track list does (see clockRounded).
 *
 * The "play on another device" button is drawn only where the browser can do it and has a device to
 * offer (see useRemotePlayback); the chosen speed carries over from track to track.
 *
 * The first render does NOT auto-play; only a user action (play, a track click, next/previous) or
 * the automatic advance on `ended` starts playback, so autoplay policies are respected.
 */
export function AudioPlayer({ tracks }: { tracks: PlayerTrack[] }) {
  const [current, setCurrent] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [pageIdx, setPageIdx] = useState(0);
  /** Durations read from file metadata, by track index (seconds). */
  const [probed, setProbed] = useState<Record<number, number>>({});
  /** A waveform picture that failed to load: that track falls back to the plain seek line. */
  const [badWave, setBadWave] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  // Only play after a deliberate selection/advance — never on the initial mount.
  const autoplay = useRef(false);
  const remote = useRemotePlayback(audioRef, tracks.length > 0);

  const pageCount = Math.max(1, Math.ceil(tracks.length / PER_PAGE));
  const page = Math.min(pageIdx, pageCount - 1);

  // Load the selected track; play it only when the change came from a user action / auto-advance.
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    setTime(0);
    setDuration(0);
    el.load();
    if (autoplay.current) {
      void el.play().catch(() => {
        /* a rejected play() (e.g. autoplay policy) just leaves the track paused — fine. */
      });
    }
  }, [current]);

  // Keep the page that contains the current track in view when it changes (next / auto-advance).
  useEffect(() => {
    setPageIdx(Math.floor(current / PER_PAGE));
  }, [current]);

  // Read durations for the visible page's tracks that state none, a few at a time, from the files.
  useEffect(() => {
    let cancelled = false;
    const start = page * PER_PAGE;
    const wanted: number[] = [];
    for (let i = start; i < Math.min(start + PER_PAGE, tracks.length); i += 1) {
      if (!formatDuration(tracks[i]!.length) && probed[i] === undefined) wanted.push(i);
    }
    if (wanted.length === 0) return;
    const live = new Set<HTMLAudioElement>();
    const release = (a: HTMLAudioElement) => {
      a.onloadedmetadata = null;
      a.onerror = null;
      a.removeAttribute('src'); // release the connection
      a.load();
      live.delete(a);
    };
    const queue = [...wanted];
    const worker = async () => {
      for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
        if (cancelled) return;
        const index = i;
        const a = new Audio();
        live.add(a);
        const seconds = await new Promise<number>((resolve) => {
          a.preload = 'metadata';
          a.onloadedmetadata = () => resolve(a.duration);
          a.onerror = () => resolve(Number.NaN);
          a.src = tracks[index]!.src;
        });
        if (cancelled) return;
        release(a);
        // -1 = "tried, unknown": recorded so the same track is never probed twice.
        setProbed((p) => ({ ...p, [index]: Number.isFinite(seconds) ? seconds : -1 }));
      }
    };
    for (let n = 0; n < Math.min(PROBES_AT_ONCE, wanted.length); n += 1) void worker();
    return () => {
      cancelled = true;
      for (const a of [...live]) release(a);
    };
    // `probed` is deliberately not a dependency: each run handles the whole visible page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, tracks]);

  const select = useCallback(
    (i: number) => {
      autoplay.current = true;
      if (i === current) {
        // Re-selecting the current track restarts it (no track change, so no load effect).
        const el = audioRef.current;
        if (el) {
          el.currentTime = 0;
          void el.play().catch(() => {});
        }
        return;
      }
      setCurrent(i);
    },
    [current],
  );

  if (tracks.length === 0) return null;

  const active = tracks[Math.min(current, tracks.length - 1)]!;
  const hasPrev = current > 0;
  const hasNext = current < tracks.length - 1;

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) void el.play().catch(() => {});
    else el.pause();
  };
  const back10 = () => {
    const el = audioRef.current;
    if (el) el.currentTime = Math.max(0, el.currentTime - 10);
  };
  const toggleMute = () => {
    const el = audioRef.current;
    if (el) el.muted = !el.muted;
  };
  const changeVolume = (v: number) => {
    const el = audioRef.current;
    if (!el) return;
    el.volume = v;
    el.muted = v === 0;
  };
  const changeRate = (r: number) => {
    const el = audioRef.current;
    if (!el) return;
    // Both: loading the next track puts the speed back to the default one.
    el.defaultPlaybackRate = r;
    el.playbackRate = r;
  };
  const seek = (t: number) => {
    const el = audioRef.current;
    if (el && Number.isFinite(t)) {
      el.currentTime = t;
      setTime(t);
    }
  };
  const onEnded = () => {
    if (hasNext) {
      autoplay.current = true;
      setCurrent(current + 1);
    } else {
      setPlaying(false);
    }
  };

  const durationOf = (i: number): string => {
    const fromMeta = formatDuration(tracks[i]!.length);
    if (fromMeta) return fromMeta;
    if (i === current && duration > 0) return clockRounded(duration);
    const p = probed[i];
    return p !== undefined && p >= 0 ? clockRounded(p) : '';
  };

  const start = page * PER_PAGE;
  const visible = tracks.slice(start, start + PER_PAGE);
  const pct = duration > 0 ? Math.min(100, (time / duration) * 100) : 0;
  const silent = muted || volume === 0;
  const wave = active.waveform && active.waveform !== badWave ? active.waveform : undefined;
  // The total as the track list prints it (stated length, else rounded), so the two always agree.
  const total = formatDuration(active.length) || (duration > 0 ? clockRounded(duration) : clock(0));

  return (
    <div className="audio-player">
      {/* Hidden engine: the bar below is the UI. preload=metadata so the total time shows at rest. */}
      <audio
        ref={audioRef}
        className="audio-el"
        preload="metadata"
        src={active.src}
        onEnded={onEnded}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onDurationChange={(e) => {
          const d = e.currentTarget.duration;
          setDuration(Number.isFinite(d) ? d : 0);
        }}
        onVolumeChange={(e) => {
          setVolume(e.currentTarget.volume);
          setMuted(e.currentTarget.muted);
        }}
        onRateChange={(e) => setRate(e.currentTarget.playbackRate)}
      >
        Your browser does not support audio playback.
      </audio>

      <div className="ap-bar" role="group" aria-label="Audio player controls" data-wave={wave ? '' : undefined}>
        <button
          type="button"
          className="ap-btn ap-play"
          onClick={togglePlay}
          aria-label={playing ? 'Pause' : 'Play'}
          title={playing ? 'Pause' : 'Play'}
        >
          {playing ? <Pause size={20} aria-hidden /> : <Play size={20} aria-hidden />}
        </button>
        <button
          type="button"
          className="ap-btn ap-back"
          onClick={back10}
          aria-label="Back 10 seconds"
          title="Back 10 seconds"
        >
          <RotateCcw size={18} aria-hidden />
        </button>
        <span className="ap-volume">
          <button
            type="button"
            className="ap-btn"
            onClick={toggleMute}
            aria-label={silent ? 'Unmute' : 'Mute'}
            aria-pressed={silent}
            title={silent ? 'Unmute' : 'Mute'}
          >
            {silent ? <VolumeX size={19} aria-hidden /> : <Volume2 size={19} aria-hidden />}
          </button>
          <input
            className="ap-range ap-vol-range"
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={silent ? 0 : volume}
            onChange={(e) => changeVolume(Number(e.target.value))}
            aria-label="Volume"
            style={{ '--pct': `${(silent ? 0 : volume) * 100}%` } as CSSProperties}
          />
        </span>
        <button
          type="button"
          className="ap-btn"
          onClick={() => select(current - 1)}
          disabled={!hasPrev}
          aria-label="Previous track"
          title="Previous track"
        >
          <SkipBack size={18} aria-hidden />
        </button>
        <button
          type="button"
          className="ap-btn"
          onClick={() => select(current + 1)}
          disabled={!hasNext}
          aria-label="Next track"
          title="Next track"
        >
          <SkipForward size={18} aria-hidden />
        </button>
        {/* Only where the browser can send the sound to another device and has one to offer. */}
        {remote.status !== 'unavailable' && (
          <button
            type="button"
            className="ap-btn ap-cast"
            onClick={remote.prompt}
            aria-label="Cast media with AirPlay / Chromecast"
            aria-pressed={remote.status === 'connected'}
            aria-busy={remote.status === 'connecting' || undefined}
            data-state={remote.status}
            title={
              remote.status === 'connected'
                ? 'Playing on another device'
                : remote.status === 'connecting'
                  ? 'Connecting to another device'
                  : 'Cast media with AirPlay / Chromecast'
            }
          >
            <Airplay size={18} aria-hidden />
          </button>
        )}
        <PlayerSettingsMenu rate={rate} onRate={changeRate} />
        <span className="ap-time" aria-label="Elapsed and total time">
          {clock(time)}
          <span className="ap-total">
            {' '}
            <span aria-hidden>/</span> {total}
          </span>
        </span>
        <span className="ap-wave" style={{ '--pct': `${pct}%` } as CSSProperties}>
          {wave && (
            <>
              <span className="ap-wave-played" aria-hidden />
              {/* The picture is black with the wave cut out of it: what shows is the box behind. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img key={wave} src={wave} alt="" aria-hidden draggable={false} onError={() => setBadWave(wave)} />
            </>
          )}
          <input
            className="ap-range ap-seek"
            type="range"
            min={0}
            max={duration > 0 ? duration : 1}
            step={0.01}
            value={duration > 0 ? Math.min(time, duration) : 0}
            onChange={(e) => seek(Number(e.target.value))}
            disabled={duration <= 0}
            aria-label={`Seek within ${active.label}`}
          />
        </span>
      </div>

      <div className="ap-tracks" data-paged={pageCount > 1 || undefined}>
        {pageCount > 1 && (
          <button
            type="button"
            className="ap-page-btn"
            onClick={() => setPageIdx(page - 1)}
            disabled={page === 0}
            aria-label="Previous tracks"
          >
            <ChevronLeft size={26} aria-hidden />
          </button>
        )}
        {/* Column-first fill (1–8 down the left, 9–16 down the right), as archive.org lays it out. */}
        <ol
          className="track-list"
          data-cols={visible.length > ROWS ? 'multi' : 'single'}
          aria-label="Playlist"
          start={start + 1}
          style={{ '--rows': Math.min(ROWS, visible.length) } as CSSProperties}
        >
          {visible.map((t, k) => {
            const i = start + k;
            const dur = durationOf(i);
            return (
              <li key={t.src}>
                <button
                  type="button"
                  className="track-row"
                  aria-current={i === current ? 'true' : undefined}
                  onClick={() => select(i)}
                >
                  <span className="track-num">{i + 1}</span>
                  <span className="track-label">
                    {t.label}
                    {t.artist && (
                      <>
                        {' - '}
                        <i>{t.artist}</i>
                      </>
                    )}
                  </span>
                  {dur && <span className="track-dur">{dur}</span>}
                </button>
              </li>
            );
          })}
        </ol>
        {pageCount > 1 && (
          <button
            type="button"
            className="ap-page-btn"
            onClick={() => setPageIdx(page + 1)}
            disabled={page >= pageCount - 1}
            aria-label="More tracks"
          >
            <ChevronRight size={26} aria-hidden />
          </button>
        )}
      </div>

      {pageCount > 1 && (
        <div className="ap-dots" role="group" aria-label="Track pages">
          {Array.from({ length: pageCount }, (_, p) => (
            <button
              key={p}
              type="button"
              className="ap-dot"
              aria-current={p === page ? 'true' : undefined}
              aria-label={`Tracks ${p * PER_PAGE + 1}–${Math.min((p + 1) * PER_PAGE, tracks.length)}`}
              onClick={() => setPageIdx(p)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
