/**
 * Profile pictures — pure helpers shared by the upload route, the serving route and their tests.
 *
 * A picture is small by construction: the browser crops it to a square and scales it down before
 * sending, and the server refuses anything over MAX_PICTURE_BYTES. It is kept on the user row as a
 * `data:` value (no extra storage service to run or back up). Only three still-image formats are
 * accepted, recognised by their first bytes — never by the name or the type the sender claims — so
 * a script, a web page or an SVG can never be stored and later served as a "picture".
 */
export const MAX_PICTURE_BYTES = 64 * 1024;
/** `data:image/jpeg;base64,` + base64 of MAX_PICTURE_BYTES, with a little room. */
const MAX_STORED_CHARS = 40 + Math.ceil(MAX_PICTURE_BYTES / 3) * 4;
/** Side of the square the browser scales to, in pixels. */
export const PICTURE_SIDE = 240;

export type PictureType = 'image/jpeg' | 'image/png' | 'image/webp';

/** The image format these bytes really are, or null when they are not an accepted picture. */
export function sniffPicture(b: Uint8Array): PictureType | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (
    b.length >= 8 &&
    b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
    b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    b.length >= 12 &&
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && // RIFF
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50 // WEBP
  ) {
    return 'image/webp';
  }
  return null;
}

/** The value stored on the user row for these (already checked) bytes. */
export function toStoredPicture(type: PictureType, bytes: Uint8Array): string {
  return `data:${type};base64,${Buffer.from(bytes).toString('base64')}`;
}

/**
 * Read a stored value back. Returns null for anything that is not one of our own pictures — an
 * empty value, an address pointing somewhere else, a different data type, bytes that do not match
 * the type they claim, or something too large — so the serving route can only ever send a picture.
 */
export function parseStoredPicture(
  value: string | null | undefined,
): { type: PictureType; bytes: Buffer } | null {
  // Longest text a picture of the allowed size can make; anything longer is not ours, and is
  // turned away before any matching or decoding work is spent on it.
  if (!value || value.length > MAX_STORED_CHARS) return null;
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+=*)$/.exec(value);
  if (!m) return null;
  const bytes = Buffer.from(m[2]!, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_PICTURE_BYTES) return null;
  const real = sniffPicture(bytes);
  if (!real || real !== m[1]) return null;
  return { type: real, bytes };
}
