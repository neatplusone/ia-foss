/**
 * Filename → MIME mapping for serving stored bytes (download + ias3 GET).
 *
 * IA's item `format` field is a human label ("Text PDF", "JPEG"), NOT a media type, and
 * ias3 uploads don't record a format at all — so neither is a valid `Content-Type`. We
 * derive the type from the filename extension and fall back to `application/octet-stream`
 * (never guess a type we can't justify; the download origin forces attachment + nosniff
 * on top of this regardless). Keep this list small and boring — common archive payloads.
 */
const EXT_TO_MIME: Record<string, string> = {
  // documents / text
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  xml: 'application/xml',
  json: 'application/json',
  csv: 'text/csv',
  epub: 'application/epub+zip',
  djvu: 'image/vnd.djvu',
  // images
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  jp2: 'image/jp2',
  // audio / video
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  // archives / data
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  torrent: 'application/x-bittorrent',
  warc: 'application/warc',
};

/**
 * Media types a browser may DISPLAY when the file URL is opened directly, instead of being forced to
 * download — as archive.org does for pictures, audio, video and plain text. Deliberately only
 * PASSIVE formats: nothing here can run script or load other resources. Everything else (HTML, SVG,
 * XML, JSON, PDF, unknown types…) stays `attachment`. Opening a file inline is still confined by the
 * download origin's own domain, its `sandbox` CSP and `nosniff`.
 */
const INLINE_SAFE: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'audio/mpeg',
  'audio/wav',
  'audio/flac',
  'audio/ogg',
  'audio/mp4',
  'video/mp4',
  'video/webm',
  'text/plain',
]);

/** True when a file of this `Content-Type` may be served `Content-Disposition: inline`. */
export function isInlineSafe(contentType: string): boolean {
  return INLINE_SAFE.has(contentType.split(';')[0]!.trim().toLowerCase());
}

/** MIME type for a filename's extension, or `application/octet-stream` when unknown. */
export function contentTypeForFilename(filename: string): string {
  const base = filename.split('/').pop() ?? filename;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return 'application/octet-stream';
  const ext = base.slice(dot + 1).toLowerCase();
  return EXT_TO_MIME[ext] ?? 'application/octet-stream';
}
