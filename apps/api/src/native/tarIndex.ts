import { MAX_ENTRIES, ZipError, type RangeReader } from './zipIndex.js';

/**
 * A reader for plain (uncompressed) TAR archives, for "View Contents". A TAR has no directory: its
 * members follow one another, each behind a 512-byte header, so listing means walking the headers.
 * Reads are windowed (one ranged read covers many small members) and bounded: at most
 * {@link MAX_TAR_READS} reads and {@link MAX_ENTRIES} members, after which the listing is marked
 * truncated instead of holding a request open on a huge archive.
 *
 * Understands ustar (name + prefix), GNU long names (`L`) and pax extended headers (`x`: path,
 * size). Compressed TARs (.tar.gz …) cannot be read member-by-member and are not handled here.
 * Everything in a header is untrusted: sizes are bounds-checked against the archive and the header
 * checksum must match. Failures are {@link ZipError}s so callers treat both formats alike.
 */
export const MAX_TAR_READS = 2_000;
const WINDOW = 256 * 1024;
const MAX_META_BYTES = 64 * 1024;
/** Longest member name kept (bytes) and the most name text one listing may hold in total. */
export const MAX_NAME_BYTES = 4096;
export const MAX_NAMES_TOTAL = 4 * 1024 * 1024;
/** Most archive bytes one listing may read, whatever the number of reads. */
export const MAX_TAR_READ_BYTES = 64 * 1024 * 1024;

export interface TarEntry {
  name: string;
  size: number;
  directory: boolean;
  /** `YYYY-MM-DD hh:mm:ss` (UTC), or null. */
  modified: string | null;
  /** Offset of the member's first data byte in the archive. */
  dataOffset: number;
  readable: boolean;
}

export interface TarIndex {
  entries: TarEntry[];
  total: number;
  truncated: boolean;
}

function text(buf: Buffer, at: number, len: number): string {
  const raw = buf.subarray(at, at + len);
  const end = raw.indexOf(0);
  const cut = end < 0 ? raw : raw.subarray(0, end);
  const s = cut.toString('utf8');
  return s.includes('�') ? cut.toString('latin1') : s;
}

function num(buf: Buffer, at: number, len: number): number {
  if (buf[at]! & 0x80) {
    if (buf[at] !== 0x80) throw new ZipError('damaged TAR archive'); // negative numbers
    // GNU base-256: big-endian binary, for sizes past the octal field's 8 GiB limit.
    let v = 0n;
    for (let i = at + 1; i < at + len; i += 1) v = (v << 8n) | BigInt(buf[i]!);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipError('archive is too large to read');
    return Number(v);
  }
  const s = buf.toString('latin1', at, at + len).replace(/[\0 ]+$/g, '').trim();
  if (s === '') return 0;
  if (!/^[0-7]+$/.test(s)) throw new ZipError('damaged TAR archive');
  return parseInt(s, 8);
}

function checksumOk(block: Buffer): boolean {
  let stored: number;
  try {
    stored = num(block, 148, 8);
  } catch {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  return sum === stored;
}

function when(seconds: number): string | null {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 253_402_300_799) return null;
  return new Date(seconds * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

/** pax records: `<len> <key>=<value>\n`, repeated. */
function pax(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let at = 0;
  while (at < data.length) {
    const sp = data.indexOf(0x20, at);
    if (sp < 0) break;
    const len = Number(data.toString('latin1', at, sp));
    if (!Number.isInteger(len) || len <= sp - at + 1 || at + len > data.length) break;
    const rec = data.toString('utf8', sp + 1, at + len - 1);
    const eq = rec.indexOf('=');
    if (eq > 0) out.set(rec.slice(0, eq), rec.slice(eq + 1));
    at += len;
  }
  return out;
}

/** Walk the headers of a TAR `size` bytes long. */
export async function readTarIndex(read: RangeReader, size: number): Promise<TarIndex> {
  if (size < 512) throw new ZipError('not a TAR archive');
  let reads = 0;
  let readBytes = 0;
  let nameBytes = 0;
  let win: Buffer = Buffer.alloc(0);
  let winAt = 0;
  /** Bytes `start..start+len-1`, from the current window when it has them; null = budget spent. */
  const take = async (start: number, len: number): Promise<Buffer | null> => {
    if (start < winAt || start + len > winAt + win.length) {
      if (reads >= MAX_TAR_READS || readBytes >= MAX_TAR_READ_BYTES) return null;
      reads += 1;
      winAt = start;
      win = await read(start, Math.min(size, start + Math.max(len, WINDOW)) - 1);
      readBytes += win.length;
      if (win.length < len) throw new ZipError('damaged TAR archive');
    }
    return win.subarray(start - winAt, start - winAt + len);
  };

  const entries: TarEntry[] = [];
  let truncated = false;
  let at = 0;
  let longName: string | null = null;
  let paxNext = new Map<string, string>();
  while (at + 512 <= size) {
    const block = await take(at, 512);
    if (!block) {
      truncated = true;
      break;
    }
    if (block.every((b) => b === 0)) break; // end-of-archive marker
    if (!checksumOk(block)) {
      throw new ZipError(entries.length === 0 ? 'not a TAR archive' : 'damaged TAR archive');
    }
    const type = String.fromCharCode(block[156]!);
    let memberSize = num(block, 124, 12);
    const dataAt = at + 512;
    const next = dataAt + Math.ceil(memberSize / 512) * 512;

    if (type === 'L' || type === 'x' || type === 'g' || type === 'K') {
      // Metadata for the NEXT member (or, for `g`, for all of them — ignored).
      if (type === 'L' || type === 'x') {
        if (memberSize > MAX_META_BYTES || dataAt + memberSize > size) {
          throw new ZipError('damaged TAR archive');
        }
        const data = await take(dataAt, memberSize);
        if (!data) {
          truncated = true;
          break;
        }
        if (type === 'L') longName = text(data, 0, data.length);
        else paxNext = pax(Buffer.from(data));
      }
      at = next;
      continue;
    }

    const prefix = block.toString('latin1', 257, 262) === 'ustar' ? text(block, 345, 155) : '';
    let name = longName ?? paxNext.get('path') ?? (prefix ? `${prefix}/` : '') + text(block, 0, 100);
    const paxSize = paxNext.get('size');
    if (paxSize !== undefined && /^\d{1,15}$/.test(paxSize)) memberSize = Number(paxSize);
    // GNU sparse members store a map plus packed data, not the file's bytes: list, never serve.
    const sparse = [...paxNext.keys()].some((k) => k.startsWith('GNU.sparse.'));
    const paxTime = paxNext.get('mtime');
    const modified = when(paxTime !== undefined ? Math.floor(Number(paxTime)) : num(block, 136, 12));
    longName = null;
    paxNext = new Map();

    const directory = type === '5' || name.endsWith('/');
    const regular = type === '0' || type === '\0' || type === '7';
    const nameLen = Buffer.byteLength(name);
    if (nameLen > MAX_NAME_BYTES) throw new ZipError('damaged TAR archive');
    nameBytes += nameLen;
    if (nameBytes > MAX_NAMES_TOTAL) {
      truncated = true;
      break;
    }
    name = name.replace(/^(\.\/)+/, '');
    const end = dataAt + (regular ? memberSize : 0);
    const fits = end <= size;
    if (name !== '' && name !== '.') {
      if (entries.length >= MAX_ENTRIES) {
        truncated = true;
        break;
      }
      entries.push({
        name,
        size: regular ? memberSize : 0,
        directory,
        modified,
        dataOffset: dataAt,
        readable: regular && !directory && fits && !sparse,
      });
    }
    if (!fits) {
      truncated = true; // the archive ends inside this member: nothing after it can be trusted
      break;
    }
    at = regular ? dataAt + Math.ceil(memberSize / 512) * 512 : next;
  }
  if (entries.length === 0 && !truncated) throw new ZipError('not a TAR archive');
  return { entries, total: entries.length, truncated };
}
