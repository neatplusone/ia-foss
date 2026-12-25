/**
 * Pure helpers for the /details "Download options" sidebar box (archive.org-style, format-grouped
 * and expandable). Kept separate from the `DownloadOptions` client component so the grouping logic
 * is unit-testable without rendering React.
 *
 * archive.org groups an item's files by their `format` label ("VBR MP3", "Ogg Vorbis", "PNG", …)
 * and lets the viewer expand one group to see — and download — the individual files. When a file
 * carries no `format` we fall back to its uppercased extension so every file still lands in a group.
 * A file archive.org could not recognise (format `Unknown`) gets no row, as on archive.org.
 */

/** The minimal shape the grouping needs: a path (`name`) and an optional `format` label. */
export interface GroupableFile {
  name: string;
  format?: string;
}

/** One format group: the display label and the files that belong to it (input order preserved). */
export interface FormatGroup<T extends GroupableFile> {
  format: string;
  files: T[];
}

/** Lowercased extension of a path's leaf, or '' when it has none. */
function extOf(name: string): string {
  const base = name.split('/').pop() ?? name;
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : '';
}

/** Friendlier names for a few file kinds archive.org itself only calls "Unknown". */
const BY_EXT: Record<string, string> = {
  webp: 'WebP',
  description: 'Text',
  txt: 'Text',
  md: 'Text',
  srt: 'Subtitles',
  ass: 'Subtitles',
  nfo: 'Text',
  url: 'Link',
  opus: 'Opus',
  avif: 'AVIF',
  heic: 'HEIC',
};

/** Names archive.org gives that mean nothing to a reader. */
const PLAIN: Record<string, string> = {
  'item tile': 'Item thumbnail',
  // as archive.org's own download box words them
  'image container pdf': 'PDF',
  'text pdf': 'PDF',
  'additional text pdf': 'PDF with text',
  djvutxt: 'Full text',
  'archive bittorrent': 'Torrent',
};

/**
 * Working files archive.org makes for its own use and leaves out of its download box: page
 * thumbnails, scan bookkeeping, the item's own metadata files. They stay on the "Show all" page.
 */
const NOT_OFFERED = new Set([
  'jpeg thumb', 'thumbnail', 'metadata', 'scandata', 'djvu xml', 'columbia peaks', 'spectrogram',
]);

/**
 * Whether a file belongs in the download box. Working files do not (see NOT_OFFERED), and neither
 * does a file whose format is the word "Unknown": archive.org writes that for a file it does not
 * recognise (a tracker module, a `.plist`, a `.js`) and gives such files no row in its box. Checked
 * 2026-11-21 on booster-diskmag-hun, AboutBan1935, simpsons-lat.375923 and clashofclans_201803,
 * the last of which holds 17 such files and offers only its torrent. A file with no format at all
 * (an upload made here) is another matter: it is listed, under its extension.
 */
export function offeredForDownload(file: GroupableFile): boolean {
  const format = (file.format ?? '').trim().toLowerCase();
  return format !== 'unknown' && !NOT_OFFERED.has(format);
}

/** Sound files archive.org draws a waveform picture for. */
const SOUND_EXTS = new Set(['mp3', 'flac', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'm4b', 'aac', 'wma', 'aiff', 'aif', 'shn', 'ape']);

/** A path without its extension (`A01 Song.flac` → `A01 Song`). */
function stemOf(name: string): string {
  const ext = extOf(name);
  return ext ? name.slice(0, name.length - ext.length - 1) : name;
}

/**
 * The waveform pictures of a sound item: archive.org makes a `{track}.png` beside every
 * `{track}.flac` / `.mp3` for its player's progress bar (format "PNG", next to the
 * `{track}_spectrogram.png` it calls "Spectrogram"). They are working files like the spectrograms
 * and get no row of their own in the download box. A PNG with no sound file of the same name (a
 * cover, a scan) is an ordinary picture and stays.
 */
export function waveformPictures<T extends GroupableFile>(files: T[]): Set<T> {
  const tracks = new Set(files.filter((f) => SOUND_EXTS.has(extOf(f.name))).map((f) => stemOf(f.name)));
  if (tracks.size === 0) return new Set();
  return new Set(files.filter((f) => extOf(f.name) === 'png' && tracks.has(stemOf(f.name))));
}

/**
 * The group label for a file: its `format` when it says something, else a name from its
 * extension, else "Other". archive.org labels files it does not recognise "Unknown" (a `.webp`
 * cover, a `.description` text); that word is never shown. Such files have no row in the box
 * (see offeredForDownload) unless they are all the item has, and then the extension names them.
 */
export function formatLabel(file: GroupableFile): string {
  const fmt = (file.format ?? '').trim();
  if (fmt && fmt.toLowerCase() !== 'unknown') return PLAIN[fmt.toLowerCase()] ?? fmt;
  // A file saved from a web address can end in more than an extension (`index.html?C=M;O=A`):
  // only the letters and digits right after the dot name a kind of file.
  const ext = /^[a-z0-9]{1,12}(?![a-z0-9])/.exec(extOf(file.name))?.[0] ?? '';
  if (!ext) return 'Other';
  return BY_EXT[ext] ?? ext.toUpperCase();
}

/**
 * Group the files offered for download by `formatLabel`, in alphabetical order of label, as archive.org lists them. The
 * files within each group keep their incoming order, so the caller controls per-file sorting.
 */
export function groupByFormat<T extends GroupableFile>(files: T[]): FormatGroup<T>[] {
  const map = new Map<string, T[]>();
  // Working files and files of unknown kind are left out, unless they are all the item has.
  const waveforms = waveformPictures(files);
  const offered = files.filter((f) => offeredForDownload(f) && !waveforms.has(f));
  for (const f of offered.length > 0 ? offered : files) {
    const label = formatLabel(f);
    const bucket = map.get(label);
    if (bucket) bucket.push(f);
    else map.set(label, [f]);
  }
  return [...map.entries()]
    .map(([format, groupFiles]) => ({ format, files: groupFiles }))
    .sort((a, b) => a.format.localeCompare(b.format, 'en', { sensitivity: 'base' }));
}
