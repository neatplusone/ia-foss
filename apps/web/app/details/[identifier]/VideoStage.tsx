'use client';

import type { ReactEventHandler, RefObject } from 'react';
import { Video, VideoPlayer, VideoSkin } from '@videojs/react/video';
import '@videojs/react/video/skin.css';

/**
 * The Video.js 10 part of the video theater, in a file of its own so that the library and its
 * stylesheet are fetched only by pages that actually show a video (VideoTheater imports this in the browser).
 *
 * Video.js 10 is components, not `videojs(el, options)`: `VideoPlayer` holds the state, `VideoSkin`
 * draws the controls and the poster, and `Video` is a plain `<video>` — no streaming engine is
 * loaded; the browser plays the MP4/WebM itself and picks the first `<source>` it can play.
 * `preload="none"`: nothing is fetched until the viewer presses play.
 */
export interface VideoStageProps {
  /** Addresses the browser may play, best candidate first. */
  sources: { src: string; type?: string }[];
  /** The still shown before playback; none = a plain black stage. */
  poster?: string;
  videoRef: RefObject<HTMLVideoElement | null>;
  onPosterError: () => void;
  onDurationChange: ReactEventHandler<HTMLVideoElement>;
  onEnded: ReactEventHandler<HTMLVideoElement>;
  /** None of the sources could be played (see `lastSourceFailed` in VideoTheater). */
  onUnplayable: () => void;
}

export function VideoStage({
  sources,
  poster,
  videoRef,
  onPosterError,
  onDurationChange,
  onEnded,
  onUnplayable,
}: VideoStageProps) {
  return (
    <VideoPlayer poster={poster ?? null}>
      <VideoSkin
        className="vt-skin"
        renderPoster={(props) => (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            {...props}
            alt=""
            onError={(e) => {
              props.onError?.(e);
              onPosterError();
            }}
          />
        )}
      >
        <Video
          ref={videoRef}
          playsInline
          preload="none"
          fallback="Your browser does not support video playback."
          onDurationChange={onDurationChange}
          onEnded={onEnded}
        >
          {sources.map((s, i) => (
            <source
              key={s.src}
              src={s.src}
              type={s.type}
              onError={i === sources.length - 1 ? onUnplayable : undefined}
            />
          ))}
        </Video>
      </VideoSkin>
    </VideoPlayer>
  );
}
