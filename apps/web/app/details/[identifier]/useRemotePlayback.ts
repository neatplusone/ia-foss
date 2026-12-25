'use client';

import { type RefObject, useCallback, useEffect, useState } from 'react';

/**
 * Playing on another device (a TV, a speaker) with what the browser itself offers, and nothing
 * else: no Google Cast SDK, no third-party script.
 *
 *  - Safari: `webkitShowPlaybackTargetPicker()` opens the AirPlay picker;
 *    `webkitplaybacktargetavailabilitychanged` says whether there is a device to pick, and
 *    `webkitcurrentplaybacktargetiswirelesschanged` whether one is playing. archive.org's player
 *    uses the same call for its "Cast media with AirPlay / Chromecast" button.
 *  - Elsewhere: the Remote Playback API (`media.remote`), where the browser has it (Chrome, Edge).
 *    `watchAvailability` says whether a device is there; a browser that cannot keep watch rejects
 *    with NotSupportedError, and then the button is shown and `prompt()` finds out.
 *
 * A browser with neither (Firefox) reports `unavailable` for good, so no dead button is drawn.
 * The media element must not carry `disableRemotePlayback`.
 */
export type RemotePlaybackStatus = 'unavailable' | 'available' | 'connecting' | 'connected';

/** Safari's AirPlay additions to a media element. */
interface WebKitTargets {
  webkitShowPlaybackTargetPicker?: () => void;
  webkitCurrentPlaybackTargetIsWireless?: boolean;
}

export function useRemotePlayback(
  ref: RefObject<HTMLMediaElement | null>,
  /** False while the media element is not on the page. */
  mounted: boolean,
): { status: RemotePlaybackStatus; prompt: () => void } {
  const [available, setAvailable] = useState(false);
  const [link, setLink] = useState<'disconnected' | 'connecting' | 'connected'>('disconnected');

  useEffect(() => {
    const el = ref.current;
    if (!mounted || !el) return;
    const reset = () => {
      setAvailable(false);
      setLink('disconnected');
    };

    const wk = el as HTMLMediaElement & WebKitTargets;
    if (typeof wk.webkitShowPlaybackTargetPicker === 'function') {
      const onAvailability = (e: Event) =>
        setAvailable((e as Event & { availability?: string }).availability === 'available');
      const onWireless = () => setLink(wk.webkitCurrentPlaybackTargetIsWireless ? 'connected' : 'disconnected');
      // Safari answers with the current availability as soon as somebody listens.
      el.addEventListener('webkitplaybacktargetavailabilitychanged', onAvailability);
      el.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', onWireless);
      onWireless();
      return () => {
        el.removeEventListener('webkitplaybacktargetavailabilitychanged', onAvailability);
        el.removeEventListener('webkitcurrentplaybacktargetiswirelesschanged', onWireless);
        reset();
      };
    }

    const remote: RemotePlayback | undefined = el.remote;
    if (!remote || typeof remote.prompt !== 'function' || typeof remote.watchAvailability !== 'function') return;
    let gone = false;
    let watch: number | undefined;
    const stopWatching = (id: number) => {
      void remote.cancelWatchAvailability(id).catch(() => {});
    };
    remote
      .watchAvailability((isAvailable) => {
        if (!gone) setAvailable(isAvailable);
      })
      .then(
        (id) => {
          if (gone) stopWatching(id);
          else watch = id;
        },
        (err: unknown) => {
          // Cannot keep watch (to save power, say): offer the button, and let prompt() find out.
          // Any other refusal (remote playback switched off) leaves the button hidden.
          if (!gone && (err as { name?: string } | null)?.name === 'NotSupportedError') setAvailable(true);
        },
      );
    const onState = () => setLink(remote.state);
    remote.addEventListener('connecting', onState);
    remote.addEventListener('connect', onState);
    remote.addEventListener('disconnect', onState);
    onState();
    return () => {
      gone = true;
      if (watch !== undefined) stopWatching(watch);
      remote.removeEventListener('connecting', onState);
      remote.removeEventListener('connect', onState);
      remote.removeEventListener('disconnect', onState);
      reset();
    };
  }, [ref, mounted]);

  /** Open the browser's device picker. Call from a click: browsers want a user action for it. */
  const prompt = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const wk = el as HTMLMediaElement & WebKitTargets;
    try {
      if (typeof wk.webkitShowPlaybackTargetPicker === 'function') {
        wk.webkitShowPlaybackTargetPicker();
        return;
      }
      // Rejects when the picker is dismissed, no device suits this file, or one is already open:
      // none of that needs telling; the button simply stays as it was.
      void el.remote?.prompt().catch(() => {});
    } catch {
      /* same: nothing to tell */
    }
  }, [ref]);

  const status: RemotePlaybackStatus =
    link === 'connected' ? 'connected' : link === 'connecting' ? 'connecting' : available ? 'available' : 'unavailable';
  return { status, prompt };
}
