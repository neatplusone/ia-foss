/**
 * Operator stats toggles, read SERVER-SIDE from `process.env`. Mirrors @ia-foss/core
 * `boolEnv` semantics (`'true'`/`'1'` ⇒ on, anything else — including unset — ⇒ off), so the
 * web UI gates the same way the ITEMS engine does (`packages/core/src/config.ts`). DEFAULT OFF:
 * a privacy-respecting instance shows no engagement metrics and drives none of their side effects.
 *
 * When a metric's toggle is OFF the UI must: not display the count, and not drive the metric
 * (no view POST; no star button). Pure + `env`-injectable so it is unit-testable.
 */
export interface StatsToggles {
  /** View counting + the passive view POST on the details page. */
  views: boolean;
  /** The favorite (star) button + the Favorites profile tab + the favorites count. */
  favorites: boolean;
  /** The downloads count in the details sidebar. */
  downloads: boolean;
}

function boolEnv(v: string | undefined): boolean {
  return v === 'true' || v === '1';
}

export function getStatsToggles(env: Record<string, string | undefined> = process.env): StatsToggles {
  return {
    views: boolEnv(env.IA_STATS_VIEWS),
    favorites: boolEnv(env.IA_STATS_FAVORITES),
    downloads: boolEnv(env.IA_STATS_DOWNLOADS),
  };
}

/**
 * Whether the "Download all as ZIP" affordance is offered (the /compress link in the details
 * Download-options box). Same `boolEnv` semantics as the stat toggles — `'true'`/`'1'` ⇒ on,
 * anything else (including unset) ⇒ OFF by default. Streaming a whole item as a ZIP is costly, so a
 * cautious instance leaves it off; the API route that serves /compress is gated separately. Pure +
 * `env`-injectable so it is unit-testable.
 */
export function zipDownloadEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return boolEnv(env.IA_ENABLE_ZIP_DOWNLOAD);
}

/**
 * Whether item Reviews are enabled (the Reviews section + write-a-review form on the details page,
 * and the `/api/review` write route). Same `boolEnv` semantics as the stat toggles — `'true'`/`'1'`
 * ⇒ on, anything else (including unset) ⇒ OFF by default, so a reserved instance carries no
 * user-generated review content or its moderation surface until the operator opts in. Pure +
 * `env`-injectable so it is unit-testable.
 */
export function reviewsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return boolEnv(env.IA_ENABLE_REVIEWS);
}

/**
 * Whether user Lists are enabled (the "Add to list" button + popover on the details page, the
 * `/api/list` write route, and the profile "Lists" tab). ON unless switched off: a list is a
 * person's own private collection of items (only they can see it), archive.org always shows the
 * button, and nothing about it is public. `IA_ENABLE_LISTS=false` (or `0`) turns the feature off.
 * Pure + `env`-injectable so it is unit-testable.
 */
export function listsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env.IA_ENABLE_LISTS?.trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'off' || v === 'no');
}

/**
 * Which copy of a recording an audio item's player plays when the item holds several
 * (`IA_AUDIO_PLAY`): `smaller` (the default, as on archive.org) plays the MP3 made from the upload
 * when there is one, so a visitor is not sent a 100-220 MB FLAC per track; `original` plays the
 * uploaded file itself. Anything else (including unset) means `smaller`. Either way each recording
 * is listed once, and every copy stays in the download box. Pure + `env`-injectable.
 */
/**
 * What the audio player calls a track (`IA_AUDIO_TRACK_NAMES`): `title` (the default, as on
 * archive.org) is the title the file itself states ("Intro"), falling back to the file's name;
 * `file` is always the file's name, tidied ("01 hoxton - intro"), which usually carries the track
 * number and the artist too. Anything else (including unset) means `title`.
 */
export function audioTrackNames(
  env: Record<string, string | undefined> = process.env,
): 'title' | 'file' {
  const v = env.IA_AUDIO_TRACK_NAMES?.trim().toLowerCase();
  return v === 'file' || v === 'files' || v === 'filename' ? 'file' : 'title';
}

export function audioPlayPreference(
  env: Record<string, string | undefined> = process.env,
): 'smaller' | 'original' {
  const v = env.IA_AUDIO_PLAY?.trim().toLowerCase();
  return v === 'original' || v === 'originals' ? 'original' : 'smaller';
}
