/**
 * ias3 upload wire-mapping + identifier helpers (Phase 6, slice d).
 *
 * SERVER ONLY (uses `node:buffer`). Consumed by the `/api/upload` proxy to translate a browser
 * upload form into the exact ias3 request shape apps/api accepts. The wire format is cited to the
 * `internetarchive` 5.12.1 client (`iarequest.py:_add_metadata_headers`, `utils.needs_quote`) and
 * matched against apps/api's decoder (`apps/api/src/ias3/headers.ts`, regex
 * `/^x-archive-(meta|filemeta)(\d{2,})-(.+)$/`) so a browser upload is wire-identical to an
 * `ia`-CLI upload.
 *
 * Mapping (per metadata value, in authored order within each key):
 *   - header name  = `x-archive-meta{NN}-{key}` where `{NN}` is the zero-padded, 2-digit per-value
 *     index (`f'{idx:02d}'`) and `_` in the key is doubled to `--` (`.replace('_', '--')`).
 *   - header value = `uri({pythonQuote(value)})` iff the value `needs_quote` (contains a non-ASCII
 *     char OR whitespace), else the value verbatim. `pythonQuote` is `urllib.parse.quote(v,
 *     safe='/')`: percent-encode every byte except `[A-Za-z0-9_.-~/]`.
 *   - empty values are skipped (the client never emits them).
 */
import { Buffer } from 'node:buffer';
import { slugify } from './slug';

// --- metadata value encoding (needs_quote + uri(quote(...))) -----------------------------------

/** `internetarchive.utils.needs_quote`: a value needs `uri(...)` wrapping iff it is non-ASCII or
 *  contains whitespace. */
export function needsQuote(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[^\x00-\x7f]/.test(value) || /\s/.test(value);
}

/** The always-safe set for `urllib.parse.quote(s, safe='/')`: unreserved RFC-3986 chars + `/`. */
const QUOTE_SAFE = /[A-Za-z0-9_.~/-]/;

/** `urllib.parse.quote(value, safe='/')`: percent-encode each UTF-8 byte except the safe set.
 *  The apps/api decoder reverses this with `decodeURIComponent` after stripping `uri(...)`. */
export function pythonQuote(value: string): string {
  let out = '';
  for (const byte of Buffer.from(value, 'utf8')) {
    const ch = String.fromCharCode(byte);
    if (byte < 0x80 && QUOTE_SAFE.test(ch)) {
      out += ch;
    } else {
      out += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
    }
  }
  return out;
}

/** Encode a single metadata value for an `x-archive-meta*` header value. */
export function encodeMetaValue(value: string): string {
  return needsQuote(value) ? `uri(${pythonQuote(value)})` : value;
}

/** Build the `x-archive-meta{NN}-{key}` header name for a value at index `idx` of `key`. */
export function metaHeaderName(key: string, idx: number): string {
  const nn = String(idx).padStart(2, '0');
  // The `ia` client applies `.replace('_', '--')` to the WHOLE header key; the `x-archive-meta`
  // prefix carries no underscore, so only the metadata key's underscores double.
  return `x-archive-meta${nn}-${key.replace(/_/g, '--')}`;
}

/**
 * Map an ordered metadata map (key → ordered values) to ias3 request headers. Repeated values of a
 * key (`subject`, `collection`, …) become `x-archive-meta00-subject`, `x-archive-meta01-subject`,
 * … — the exact numbering apps/api's decoder reassembles via `fieldsToMap`. Empty values are
 * skipped. Header names are lowercase (HTTP field names are case-insensitive; Fastify lowercases).
 */
export function metadataToIas3Headers(map: Record<string, string[]>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, values] of Object.entries(map)) {
    values.forEach((value, idx) => {
      if (value == null || value === '') return;
      headers[metaHeaderName(key, idx)] = encodeMetaValue(value);
    });
  }
  return headers;
}

// --- metadata map assembly ---------------------------------------------------------------------

export interface UploadMetadataInput {
  title?: string;
  description?: string;
  creator?: string;
  date?: string;
  mediatype?: string;
  licenseurl?: string;
  language?: string;
  subject?: string[];
  collection?: string[];
}

/**
 * Build an ordered metadata map from the submitted form fields, trimming and dropping empties.
 * Single-valued keys first (stable, human-readable order), then the repeatable `subject` and
 * `collection` lists preserving authored order. Keys use IA wire names (already lowercase:
 * `title`, `licenseurl`, …), so no key-casing step is needed.
 */
export function buildMetadataMap(input: UploadMetadataInput): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  const put = (key: string, value: string | null | undefined): void => {
    if (value == null) return;
    const trimmed = value.trim();
    if (!trimmed) return;
    (map[key] ??= []).push(trimmed);
  };
  const putMany = (key: string, values: (string | null | undefined)[] | undefined): void => {
    for (const v of values ?? []) put(key, v);
  };

  put('title', input.title);
  put('mediatype', input.mediatype);
  put('description', input.description);
  put('creator', input.creator);
  put('date', input.date);
  put('language', input.language);
  put('licenseurl', input.licenseurl);
  putMany('subject', input.subject);
  putMany('collection', input.collection);
  return map;
}

// --- identifier derivation + validation --------------------------------------------------------

/**
 * IA item identifier rule, inlined from `@ia-foss/core` `IdentifierSchema` (not a dependency of
 * apps/web): 3–100 chars of `[A-Za-z0-9._-]`, not beginning with `.`, `_` or `-`; user items may
 * begin with `@`. Keeping it in sync is cheap (one regex); the cross-language authority is
 * docs/CONTRACT.md §1/§6, which both copies cite.
 */
export const IDENTIFIER_RE = /^(@[A-Za-z0-9._-]{2,99}|[A-Za-z0-9][A-Za-z0-9._-]{2,99})$/;

/** CONTRACT §6.1 reserved identifiers (mirrors apps/api `RESERVED_IDENTIFIERS`). Surface a clear
 *  message client-side rather than letting apps/api answer with an opaque S3 AccessDenied. */
const RESERVED_IDENTIFIERS = new Set([
  'search',
  'details',
  'download',
  'metadata',
  'services',
  'account',
  'web',
  'cdx',
  'advancedsearch',
  'admin',
  'api',
  'internal',
  // /healthz and /healthz/storage answer for the service itself (monitoring).
  'healthz',
]);

export function isValidIdentifier(identifier: string): boolean {
  return IDENTIFIER_RE.test(identifier);
}

export function isReservedIdentifier(identifier: string): boolean {
  return RESERVED_IDENTIFIERS.has(identifier.toLowerCase());
}

// In its own module so the upload form in the browser shows the same address the server makes.
export { slugify } from './slug';

export interface DeriveIdentifierResult {
  identifier?: string;
  error?: string;
}

/**
 * Resolve the item identifier: an explicit `identifier` field (validated verbatim) wins; otherwise
 * derive one by slugifying the title. Returns a readable error (never a partial identifier) when
 * the explicit value is invalid or the title yields no usable slug.
 */
export function deriveIdentifier(
  explicit: string | undefined,
  title: string | undefined,
): DeriveIdentifierResult {
  const raw = (explicit ?? '').trim();
  if (raw) {
    if (!isValidIdentifier(raw)) {
      return {
        error:
          `Invalid identifier "${raw}". Use 3–100 characters of letters, digits, ` +
          `. _ or -, not starting with . _ or -.`,
      };
    }
    return { identifier: raw };
  }
  const slug = slugify(title ?? '');
  if (slug.length < 3) {
    return {
      error: 'Could not derive an identifier from the title; enter an identifier explicitly.',
    };
  }
  if (!isValidIdentifier(slug)) {
    return { error: 'Could not derive a valid identifier; enter an identifier explicitly.' };
  }
  return { identifier: slug };
}

// --- ias3 auth + filenames ---------------------------------------------------------------------

/** The one auth scheme the ias3 surface accepts (CONTRACT §7): `LOW {accessKey}:{secret}`. */
export function lowAuthHeader(accessKey: string, secret: string): string {
  return `LOW ${accessKey}:${secret}`;
}

/** Said when the archive's storage (its bucket) failed or did not answer: nothing was kept. */
export const STORAGE_DOWN =
  'The archive’s storage is unavailable right now. Please try again in a few minutes.';

/** The items service answered that its storage is down (and not, say, that uploads come too fast). */
export function storageDown(res: Response): boolean {
  return res.status === 503 && res.headers.get('x-ia-storage') === 'unavailable';
}

/** Reduce a browser `File.name` to a safe, single-segment ias3 key (no directory traversal). */
export function sanitizeFilename(name: string): string {
  const base = name.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '';
  const cleaned = base.replace(/^\.+/, '').trim();
  return cleaned || 'file';
}

/** The sentence of an ias3 refusal (4xx), in the storage service's own words. The short code
 *  ("AccessDenied") is left out: it reads as jargon next to the sentence. */
export async function s3ErrorMessage(res: Response): Promise<string> {
  return (await s3Error(res)).message || 'it was not accepted';
}

/** The S3 error code (`<Code>`) and sentence (`<Message>`) of an ias3 refusal, read once. */
export async function s3Error(res: Response): Promise<{ code: string; message: string }> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    /* body unreadable */
  }
  return {
    code: /<Code>([\s\S]*?)<\/Code>/.exec(text)?.[1]?.trim() ?? '',
    message: /<Message>([\s\S]*?)<\/Message>/.exec(text)?.[1]?.trim() ?? '',
  };
}
