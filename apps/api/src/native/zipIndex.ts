import { Transform, type Readable } from 'node:stream';
import { createInflateRaw } from 'node:zlib';

/**
 * Read INSIDE a stored ZIP without downloading it (archive.org's "View Contents").
 *
 * A ZIP keeps its table of contents (the central directory) at the END of the file, so listing it
 * needs only the tail, and one member needs only that member's byte range — both are ranged reads
 * against the blob store, which works the same on local disk and on S3.
 *
 * The archive is untrusted input. Everything read from it is bounded: the directory size, the number
 * of entries listed, name lengths, and — when a member is served — the number of bytes inflated
 * (never more than the size the directory declared, so a "zip bomb" cannot expand past what the
 * listing showed). Encrypted members and compression methods other than stored/deflate are listed
 * but not readable.
 */
export const MAX_DIRECTORY_BYTES = 16 * 1024 * 1024;
export const MAX_ENTRIES = 20_000;
export const MAX_MEMBER_BYTES = 2 * 1024 * 1024 * 1024;

export interface ZipEntry {
  name: string;
  /** Uncompressed size in bytes, as the directory declares it. */
  size: number;
  compressedSize: number;
  /** 0 = stored, 8 = deflate; anything else cannot be read here. */
  method: number;
  directory: boolean;
  encrypted: boolean;
  /** `YYYY-MM-DD hh:mm:ss` as stored (ZIP times carry no time zone), or null. */
  modified: string | null;
  /** Offset of the member's local header in the archive. */
  offset: number;
  /** True when this server can stream the member's bytes. */
  readable: boolean;
}

export interface ZipIndex {
  entries: ZipEntry[];
  /** Entries the archive says it has (may exceed `entries.length` when the listing was cut). */
  total: number;
  truncated: boolean;
}

export class ZipError extends Error {}

/** Inclusive ranged read of the archive: bytes `start..end`. */
export type RangeReader = (start: number, end: number) => Promise<Buffer>;

const EOCD = 0x06054b50;
const EOCD64_LOCATOR = 0x07064b50;
const EOCD64 = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

function u64(buf: Buffer, at: number): number {
  const v = buf.readBigUInt64LE(at);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipError('archive is too large to read');
  return Number(v);
}

function decodeName(raw: Buffer, utf8: boolean): string {
  if (utf8) return raw.toString('utf8');
  // Not flagged UTF-8: most tools still write UTF-8; fall back to Latin-1 for legacy code pages.
  const text = raw.toString('utf8');
  return text.includes('�') ? raw.toString('latin1') : text;
}

function dosTime(date: number, time: number): string | null {
  if (date === 0) return null;
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const y = 1980 + (date >> 9);
  const mo = (date >> 5) & 0xf;
  const d = date & 0x1f;
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${p(y, 4)}-${p(mo)}-${p(d)} ${p(time >> 11)}:${p((time >> 5) & 0x3f)}:${p((time & 0x1f) * 2)}`;
}

/** Read and parse the central directory of an archive `size` bytes long. */
export async function readZipIndex(read: RangeReader, size: number): Promise<ZipIndex> {
  if (size < 22) throw new ZipError('not a ZIP archive');
  const tailLen = Math.min(size, 22 + 0xffff);
  const tailStart = size - tailLen;
  const tail = await read(tailStart, size - 1);
  let at = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD && i + 22 + tail.readUInt16LE(i + 20) <= tail.length) {
      at = i;
      break;
    }
  }
  if (at < 0) throw new ZipError('not a ZIP archive');

  let total = tail.readUInt16LE(at + 10);
  let dirSize = tail.readUInt32LE(at + 12);
  let dirOffset = tail.readUInt32LE(at + 16);
  if (total === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) {
    const locAt = tailStart + at - 20;
    if (locAt < 0) throw new ZipError('damaged ZIP archive');
    const loc = await read(locAt, locAt + 19);
    if (loc.readUInt32LE(0) !== EOCD64_LOCATOR) throw new ZipError('damaged ZIP archive');
    const eocd64At = u64(loc, 8);
    if (eocd64At + 56 > size) throw new ZipError('damaged ZIP archive');
    const e = await read(eocd64At, eocd64At + 55);
    if (e.readUInt32LE(0) !== EOCD64) throw new ZipError('damaged ZIP archive');
    total = u64(e, 32);
    dirSize = u64(e, 40);
    dirOffset = u64(e, 48);
  }
  if (dirOffset + dirSize > size) throw new ZipError('damaged ZIP archive');
  if (dirSize > MAX_DIRECTORY_BYTES) throw new ZipError('this archive has too many files to list');
  if (dirSize === 0) return { entries: [], total: 0, truncated: false };

  const dir = await read(dirOffset, dirOffset + dirSize - 1);
  const entries: ZipEntry[] = [];
  let p = 0;
  while (p + 46 <= dir.length && entries.length < MAX_ENTRIES) {
    if (dir.readUInt32LE(p) !== CENTRAL) break;
    const flags = dir.readUInt16LE(p + 8);
    const method = dir.readUInt16LE(p + 10);
    const time = dir.readUInt16LE(p + 12);
    const date = dir.readUInt16LE(p + 14);
    let compressedSize = dir.readUInt32LE(p + 20);
    let fullSize = dir.readUInt32LE(p + 24);
    const nameLen = dir.readUInt16LE(p + 28);
    const extraLen = dir.readUInt16LE(p + 30);
    const commentLen = dir.readUInt16LE(p + 32);
    let offset = dir.readUInt32LE(p + 42);
    const next = p + 46 + nameLen + extraLen + commentLen;
    if (next > dir.length) break;
    const name = decodeName(dir.subarray(p + 46, p + 46 + nameLen), (flags & 0x800) !== 0);

    // ZIP64 extra field: the 64-bit values, in this fixed order, only for fields set to all-ones.
    let x = p + 46 + nameLen;
    const extraEnd = x + extraLen;
    while (x + 4 <= extraEnd) {
      const id = dir.readUInt16LE(x);
      const len = dir.readUInt16LE(x + 2);
      if (x + 4 + len > extraEnd) break;
      if (id === 0x0001) {
        let q = x + 4;
        const end = q + len;
        if (fullSize === 0xffffffff && q + 8 <= end) {
          fullSize = u64(dir, q);
          q += 8;
        }
        if (compressedSize === 0xffffffff && q + 8 <= end) {
          compressedSize = u64(dir, q);
          q += 8;
        }
        if (offset === 0xffffffff && q + 8 <= end) offset = u64(dir, q);
      }
      x += 4 + len;
    }

    const directory = name.endsWith('/');
    const encrypted = (flags & 0x1) !== 0;
    entries.push({
      name,
      size: fullSize,
      compressedSize,
      method,
      directory,
      encrypted,
      modified: dosTime(date, time),
      offset,
      readable:
        !directory &&
        !encrypted &&
        (method === 0 || method === 8) &&
        fullSize <= MAX_MEMBER_BYTES &&
        offset + 30 <= size &&
        (method !== 0 || compressedSize === fullSize) &&
        // Real deflate output is never much larger than its input. Refusing more bounds the work
        // one request can cause to about the member's declared size (no padded, empty blocks).
        compressedSize <= fullSize + Math.ceil(fullSize / 1000) + 1024,
    });
    p = next;
  }
  return { entries, total: Math.max(total, entries.length), truncated: entries.length < total };
}

/** Passes at most `limit` bytes, then fails the stream: a member can never exceed its declared size. */
function capBytes(limit: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      seen += chunk.length;
      if (seen > limit) done(new ZipError('member is larger than the archive declares'));
      else done(null, chunk);
    },
  });
}

/**
 * Open one member for reading. `open(start, end)` is an inclusive ranged stream of the archive.
 * The returned stream yields exactly the member's bytes (at most `entry.size`).
 */
export async function openZipEntry(
  entry: ZipEntry,
  size: number,
  read: RangeReader,
  open: (start: number, end: number) => Promise<Readable>,
): Promise<Readable> {
  if (!entry.readable) throw new ZipError('this file cannot be read from the archive');
  const head = await read(entry.offset, entry.offset + 29);
  if (head.length < 30 || head.readUInt32LE(0) !== LOCAL) throw new ZipError('damaged ZIP archive');
  const start = entry.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  const end = start + entry.compressedSize - 1;
  if (end >= size) throw new ZipError('damaged ZIP archive');
  const cap = capBytes(entry.size);
  if (entry.compressedSize === 0) {
    cap.end();
    return cap;
  }
  const raw = await open(start, end);
  const inflate = entry.method === 8 ? createInflateRaw() : null;
  const fail = (err: Error) => cap.destroy(err);
  raw.on('error', fail);
  inflate?.on('error', fail);
  // Whatever ends the returned stream — finished, failed, or the client went away — release the
  // upstream read (a file descriptor or an S3 connection) and the inflater.
  cap.on('close', () => {
    raw.destroy();
    inflate?.destroy();
  });
  return inflate ? raw.pipe(inflate).pipe(cap) : raw.pipe(cap);
}
