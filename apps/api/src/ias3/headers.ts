import type { IncomingHttpHeaders } from 'node:http';
import { fieldsToMap, Visibility, type MetadataField, type MetadataMap } from '@ia-foss/core';

/**
 * ias3 request-header decoding (CONTRACT §7, operation matrix §2.1, source-cited to
 * `internetarchive` 5.12.1 `iarequest.py:122-148` / `utils.py:115-127`).
 *
 * The client emits item metadata as `x-archive-meta{NN}-{key}` and file metadata as
 * `x-archive-filemeta{NN}-{key}` where (iarequest.py `_add_metadata_headers`):
 *   - `{NN}` is a per-value index, zero-padded to 2 digits (`f'{idx:02d}'`). We accept
 *     2+ digits to be safe for >99 values.
 *   - underscores in the metadata key are doubled to `--` (`.replace('_', '--')`), so we
 *     reverse `--` → `_`.
 *   - a value is wrapped `uri({percent-encoded})` iff it `needs_quote` — i.e. contains a
 *     non-ASCII char OR whitespace (`utils.needs_quote`, using `urllib.parse.quote`,
 *     default `safe='/'`). We unwrap `uri(...)` and percent-decode.
 *   - empty values are skipped by the client (`if not value: continue`).
 *
 * Node/Fastify lowercases all incoming header names (HTTP field names are
 * case-insensitive), so decoded metadata keys are lowercase — which matches IA's wire
 * metadata namespace (e.g. `licenseurl`, CONTRACT §6.3).
 */

const META_HEADER = /^x-archive-(meta|filemeta)(\d{2,})-(.+)$/;

export type MetaScope = 'meta' | 'filemeta';

/** Decode `x-archive-{scope}{NN}-{key}` headers into an ordered MetadataMap. */
export function parseArchiveMetadataHeaders(
  headers: IncomingHttpHeaders,
  scope: MetaScope,
): MetadataMap {
  const fields: MetadataField[] = [];
  for (const [rawName, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) continue;
    const name = rawName.toLowerCase();
    const m = META_HEADER.exec(name);
    if (!m || m[1] !== scope) continue;
    const idx = Number.parseInt(m[2]!, 10);
    const key = m[3]!.replace(/--/g, '_');
    // A repeated header name arrives as string[]; join is not expected for meta headers,
    // but handle defensively by taking each value at the same index slot.
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const v of values) {
      const decoded = decodeMetaValue(v);
      if (decoded === '') continue; // client never sends empty values
      fields.push({ key, value: decoded, idx });
    }
  }
  return fieldsToMap(fields);
}

/**
 * A file's own metadata sent with its upload: `x-amz-filemeta-{key}` (rclone, boto), and the
 * archive.org spellings `x-archive-filemeta-{key}` and `x-archive-filemeta{NN}-{key}` (the `ia`
 * client). The first value of each key; what is kept of it is decided by `cleanFileMeta`.
 */
export function parseFileMetaHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const best = new Map<string, { idx: number; value: string }>();
  for (const [rawName, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) continue;
    const m = /^x-(?:amz|archive)-filemeta(\d{2,})?-(.+)$/.exec(rawName.toLowerCase());
    if (!m) continue;
    // A numbered header (`filemeta01-`) is one of several values; the lowest number is the first.
    const idx = m[1] === undefined ? -1 : Number.parseInt(m[1], 10);
    const key = m[2]!.replace(/--/g, '_');
    const value = decodeMetaValue(Array.isArray(rawValue) ? rawValue[0] ?? '' : rawValue);
    const had = best.get(key);
    if (value !== '' && (had === undefined || idx < had.idx)) best.set(key, { idx, value });
  }
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, { value }] of best) out[key] = value;
  return out;
}

/** Unwrap a `uri(...)`-wrapped, percent-encoded value; otherwise return as-is. */
export function decodeMetaValue(value: string): string {
  const m = /^uri\((.*)\)$/s.exec(value);
  if (!m) return value;
  const inner = m[1]!;
  try {
    return decodeURIComponent(inner);
  } catch {
    // Malformed percent-encoding: fall back to the raw inner text rather than 500.
    return inner;
  }
}

/** Name of the dedicated visibility transport header (addendum §SESSION-03). */
export const VISIBILITY_HEADER = 'x-archive-visibility';

/**
 * Decoded `x-archive-visibility` header (addendum §SESSION-03). Visibility is a first-class
 * item COLUMN, transported OUT-OF-BAND from `x-archive-meta*` so it never becomes an ordinary
 * metadata row. The result is a small discriminated union so the route can map `invalid` to an
 * IA 400 (no partial write) and `absent` to "keep the create default / leave existing untouched":
 *   - `{ kind: 'absent' }`  — header not sent.
 *   - `{ kind: 'valid', visibility }` — one of public|unlisted|private.
 *   - `{ kind: 'invalid', raw }` — present but not an allowed value.
 */
export type VisibilityHeaderResult =
  | { kind: 'absent' }
  | { kind: 'valid'; visibility: Visibility }
  | { kind: 'invalid'; raw: string };

/** Decode + enum-validate the dedicated `x-archive-visibility` header. */
export function parseVisibilityHeader(headers: IncomingHttpHeaders): VisibilityHeaderResult {
  const raw = firstHeader(headers[VISIBILITY_HEADER]);
  if (raw === undefined) return { kind: 'absent' };
  const parsed = Visibility.safeParse(raw.trim());
  if (!parsed.success) return { kind: 'invalid', raw };
  return { kind: 'valid', visibility: parsed.data };
}

export interface Ias3ControlHeaders {
  /** `x-archive-auto-make-bucket: 1` → create the item if absent. Absent/`0` → do not. */
  autoMakeBucket: boolean;
  /** `x-archive-queue-derive`: `0` false, `1`/absent → derive requested (default true). */
  queueDerive: boolean;
  /** `x-archive-size-hint` as bytes (string in the domain; parsed defensively). */
  sizeHint?: bigint;
  /** `x-archive-cascade-delete: 1` → also remove derivatives + original on DELETE. */
  cascadeDelete: boolean;
  /** `Content-MD5` — the `ia` client sends HEX md5 of the body (item.py:1385-1388). */
  contentMd5?: string;
  /**
   * `x-ia-create-only: 1` (this archive's own, not archive.org's) on a bucket PUT: make a NEW item
   * or nothing — an identifier already in use is refused (409) and that item is left untouched.
   * The website's new-item upload sends it; without it a bucket PUT merges, as before.
   */
  createOnly: boolean;
  /**
   * `x-ia-file-editor: 1` (this archive's own) on a file PUT: the file is being added from the
   * website's file editor, so its name is checked against the item under the commit's lock (no
   * replacing a copy the archive made, no file/folder clash). ia / rclone do not send it.
   */
  fileEditor: boolean;
}

export function parseIas3ControlHeaders(headers: IncomingHttpHeaders): Ias3ControlHeaders {
  const autoBucket = firstHeader(headers['x-archive-auto-make-bucket']);
  const queue = firstHeader(headers['x-archive-queue-derive']);
  const sizeHintRaw = firstHeader(headers['x-archive-size-hint']);
  const cascade = firstHeader(headers['x-archive-cascade-delete']);
  const md5 = firstHeader(headers['content-md5']);

  let sizeHint: bigint | undefined;
  if (sizeHintRaw && /^\d+$/.test(sizeHintRaw)) {
    try {
      sizeHint = BigInt(sizeHintRaw);
    } catch {
      sizeHint = undefined;
    }
  }

  return {
    autoMakeBucket: autoBucket === '1',
    queueDerive: queue !== '0',
    sizeHint,
    cascadeDelete: cascade === '1',
    contentMd5: md5 ? md5.trim() : undefined,
    createOnly: firstHeader(headers['x-ia-create-only']) === '1',
    fileEditor: firstHeader(headers['x-ia-file-editor']) === '1',
  };
}

function firstHeader(v: string | string[] | undefined): string | undefined {
  if (v === undefined) return undefined;
  return Array.isArray(v) ? v[0] : v;
}
