/**
 * Canonical derivative filenames (archive.org parity). Kept in a dependency-free module so routes
 * (e.g. routes/img.ts) can reference them WITHOUT importing a deriver — which would pull the native
 * `sharp` codec into the HTTP server's module graph. The derivers import these and own the actual
 * generation.
 */

/** The item's thumbnail: a small JPEG of its representative picture, whatever the item's mediatype.
 *  `/services/img` prefers it over a full-size image. */
export const THUMB_FILENAME = '__ia_thumb.jpg';

/** Normalized UTF-8 full text for text items. */
export const FULLTEXT_FILENAME = '__ia_fulltext.txt';

/** Sound files a waveform picture is drawn for: the ones the web player plays
 *  (`apps/web/app/details/[identifier]/audio.ts` `AUDIO_EXTS`). */
const SOUND_EXTS = new Set(['mp3', 'm4a', 'm4b', 'ogg', 'oga', 'opus', 'flac', 'wav', 'aac', 'wma']);

export function isSoundFile(filename: string): boolean {
  const base = filename.split('/').pop() ?? filename;
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1 && SOUND_EXTS.has(base.slice(dot + 1).toLowerCase());
}

/**
 * The waveform picture of an uploaded sound file: the same name with `.png`, beside the file
 * (`album/01 Song.flac` → `album/01 Song.png`), as archive.org names its own.
 */
export function waveformNameFor(filename: string): string {
  const slash = filename.lastIndexOf('/');
  const dot = filename.lastIndexOf('.');
  const stem = dot > slash + 1 ? filename.slice(0, dot) : filename;
  return `${stem}.png`;
}

/**
 * The names waveform pictures have in an item holding `filenames`: one per sound file. For code
 * that must not mistake such a working picture for one of the item's own (a tile, a cover).
 */
export function waveformNames(filenames: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const name of filenames) if (isSoundFile(name)) out.add(waveformNameFor(name));
  return out;
}
