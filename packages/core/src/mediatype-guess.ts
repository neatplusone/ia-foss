/**
 * What kind of item a set of files looks like, from the files' names and sizes alone.
 *
 * Used for an item whose kind nobody chose (uploaded with rclone or a bare `ia upload`, which send
 * no `mediatype`, so the item started as "data"): each time its own files change, the kind is
 * worked out again, so an item that is mostly video is filed with video. Once someone picks the
 * kind on the Manage page, it is never guessed again.
 */
import { isBookkeepingFile } from './file-names.js';

export type GuessedMediatype = 'movies' | 'audio' | 'image' | 'texts' | 'web' | 'data';

const KIND_OF_EXT: Record<string, Exclude<GuessedMediatype, 'data'>> = {};
const add = (kind: Exclude<GuessedMediatype, 'data'>, exts: string) => {
  for (const e of exts.split(' ')) KIND_OF_EXT[e] = kind;
};
add('movies', 'mp4 m4v mkv webm avi mov mpg mpeg mpe wmv flv ogv ts m2ts mts 3gp vob divx');
add('audio', 'mp3 flac wav ogg oga opus m4a m4b aac wma aif aiff alac ape mka mid midi');
add('image', 'jpg jpeg png gif webp tif tiff bmp jp2 heic heif avif');
add('texts', 'pdf epub djvu mobi azw azw3 cbz cbr fb2');
// Saved web pages (WARC files, as compressed .warc.gz, and WACZ): a "web" item, as on archive.org.
add('web', 'warc wacz');

/** The kind a file name suggests, or null for anything else (archives, data, subtitles, notes…). */
export function kindOfFileName(name: string): Exclude<GuessedMediatype, 'data'> | null {
  const base = name.slice(name.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  if (ext === 'gz' && /\.warc\.gz$/i.test(base)) return 'web';
  return KIND_OF_EXT[ext] ?? null;
}

/**
 * The kind whose files hold at least half of all the bytes, or "data" when no kind does (or there
 * are no files). Pass the item's own files only: what the archive made from them would count twice.
 */
export function guessMediatype(
  files: readonly { name: string; size: bigint | number }[],
): GuessedMediatype {
  const bytes = new Map<string, bigint>();
  let total = 0n;
  for (const f of files) {
    if (isBookkeepingFile(f.name)) continue;
    const size = BigInt(f.size);
    total += size;
    const kind = kindOfFileName(f.name);
    if (kind) bytes.set(kind, (bytes.get(kind) ?? 0n) + size);
  }
  if (total === 0n) return 'data';
  let best: GuessedMediatype = 'data';
  let most = 0n;
  // In a fixed order, so a tie always goes the same way whatever order the files are listed in.
  for (const kind of ['movies', 'audio', 'texts', 'image', 'web'] as const) {
    const n = bytes.get(kind) ?? 0n;
    if (n > most) {
      most = n;
      best = kind;
    }
  }
  return most * 2n >= total ? best : 'data';
}
