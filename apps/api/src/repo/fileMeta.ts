/**
 * Per-file descriptive fields kept from an import (`file_revision.fileMeta`).
 *
 * archive.org's `/metadata` describes each file with more than its digests: a track has a `title`,
 * a `track` number and a `length`; a film has `height` and `width`. They come from somebody else's
 * server, so only the keys named here are ever kept, each as one short string. Every reader and
 * writer goes through {@link cleanFileMeta} (the importer, both repositories and `/metadata`), so a
 * row written by other means is held to the same rule.
 */

/** The only per-file keys kept. None of them is a field this engine reports about a file itself. */
export const FILE_META_KEYS = [
  'title',
  'track',
  'length',
  'artist',
  'album',
  'creator',
  'bitrate',
  'height',
  'width',
  'rotation',
  'original',
  // Kept by rclone on every file it sends (x-amz-filemeta-rclone-*), read back from /metadata, and
  // changed with a file metadata write (-target files/<name>): the file's time on the sender's disk,
  // and a random value rclone looks for to know its upload has landed.
  'rclone-mtime',
  'rclone-update-track',
] as const;

/** The per-file keys a metadata write may change. `original` names the file a copy was made from:
 *  the archive's own record, never anyone's to write. */
export const WRITABLE_FILE_META_KEYS: readonly FileMetaKey[] = FILE_META_KEYS.filter((k) => k !== 'original');

/** What a client may set on a file it sends: cleanFileMeta, without `original`. */
export function writableFileMeta(raw: unknown): FileMeta | undefined {
  const meta = cleanFileMeta(raw);
  if (!meta) return undefined;
  delete meta.original;
  return Object.keys(meta).length > 0 ? meta : undefined;
}

export type FileMetaKey = (typeof FILE_META_KEYS)[number];

/** A flat object of short strings under {@link FILE_META_KEYS}. */
export type FileMeta = Partial<Record<FileMetaKey, string>>;

/** Longest value kept, in characters; anything longer is cut. */
export const FILE_META_MAX_VALUE_LENGTH = 500;

// Control characters (tab and newlines included) have no place in a one-line field.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/g;

/**
 * The allow-listed fields of `raw` as short strings, or undefined when there are none. A string is
 * taken as it is, a finite number as its decimal form, an array by its first entry if that is a
 * string or number; objects, booleans and anything else are dropped, as is every other key.
 */
export function cleanFileMeta(raw: unknown): FileMeta | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: FileMeta = {};
  let any = false;
  for (const key of FILE_META_KEYS) {
    // Own properties only: a key inherited from a prototype is not something the source said.
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const text = scalarText((raw as Record<string, unknown>)[key]);
    if (text === undefined) continue;
    // Cut before cleaning so a huge value costs no more than its first part.
    const value = text
      .slice(0, FILE_META_MAX_VALUE_LENGTH * 4)
      .replace(CONTROL_CHARS, ' ')
      .trim()
      .slice(0, FILE_META_MAX_VALUE_LENGTH)
      .trimEnd();
    if (value === '') continue;
    out[key] = value;
    any = true;
  }
  return any ? out : undefined;
}

function scalarText(value: unknown): string | undefined {
  const v: unknown = Array.isArray(value) ? value[0] : value;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
}
