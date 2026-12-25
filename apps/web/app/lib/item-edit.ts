/**
 * Pure helpers for the owner's metadata editor (/editxml/{id} → POST /api/items/metadata).
 *
 * The editor never writes metadata itself: the route turns the submitted fields into an ias3
 * JSON-Patch and sends it to the ITEMS engine's `POST /metadata/{id}` with the OWNER'S OWN keypair —
 * the same wire operation as `ia metadata {id} --modify`. The engine stays the single authority for
 * ownership, the moderation write-freeze and persistence (CONTRACT §6.3, §7).
 *
 * Lossless: only keys the owner actually changed appear in the patch, so every other key — including
 * ones this editor has never heard of — is left exactly as stored, in its authored order.
 */
import { cleanDescriptionHtml } from './description-clean';

/** Keys the editor never shows or accepts as metadata: identity, engine-stamped provenance, and the
 *  mediatype column (not a text field: the editor offers it as a list and saves it through
 *  `/api/items/mediatype`, the same as Manage). */
export const PROTECTED_KEYS: ReadonlySet<string> = new Set([
  'identifier',
  'mediatype',
  'uploader',
  'addeddate',
  'publicdate',
  'updatedate',
  'updater',
  'scanner',
  // Access controls: changed with their own switches (Manage → sign-in requirement; Edit files →
  // per-file lock), never as free text — a typo here would silently open or close downloads.
  'access-restricted-item',
  'locked-file',
]);

/** Fields offered first, in this order, even when the item does not carry them yet — the standard
 *  set of archive.org's metadata editor (`/editxml/{id}`). */
export const COMMON_KEYS: readonly string[] = [
  'title',
  'creator',
  'collection',
  'description',
  'date',
  'subject',
  'licenseurl',
  'language',
  'notes',
  'rights',
  'contributor',
  'publisher',
  'coverage',
];

/** Keys whose value is a small piece of HTML, written with the formatting editor and shown as
 *  formatted text on the item page. */
export const HTML_KEYS: ReadonlySet<string> = new Set(['description']);

/** Keys edited as a multi-line text area. */
export const LONG_TEXT_KEYS: ReadonlySet<string> = new Set(['description', 'notes', 'rights']);

/** System fields shown read-only in the editor (greyed, never submitted), in display order. */
export const READONLY_TOP_KEYS: readonly string[] = ['identifier', 'mediatype'];
export const READONLY_BOTTOM_KEYS: readonly string[] = [
  'publicdate',
  'addeddate',
  'uploader',
  'updater',
  'updatedate',
  'scanner',
];

/** Licences offered by the `licenseurl` picker; any other URL is kept and edited as free text. */
export const LICENSES: readonly { label: string; url: string }[] = [
  { label: 'CC0 1.0 Universal (public domain dedication)', url: 'https://creativecommons.org/publicdomain/zero/1.0/' },
  { label: 'Public Domain Mark 1.0', url: 'https://creativecommons.org/publicdomain/mark/1.0/' },
  { label: 'Attribution 4.0 (CC BY)', url: 'https://creativecommons.org/licenses/by/4.0/' },
  { label: 'Attribution-ShareAlike 4.0 (CC BY-SA)', url: 'https://creativecommons.org/licenses/by-sa/4.0/' },
  { label: 'Attribution-NoDerivs 4.0 (CC BY-ND)', url: 'https://creativecommons.org/licenses/by-nd/4.0/' },
  { label: 'Attribution-NonCommercial 4.0 (CC BY-NC)', url: 'https://creativecommons.org/licenses/by-nc/4.0/' },
  { label: 'Attribution-NonCommercial-ShareAlike 4.0 (CC BY-NC-SA)', url: 'https://creativecommons.org/licenses/by-nc-sa/4.0/' },
  { label: 'Attribution-NonCommercial-NoDerivs 4.0 (CC BY-NC-ND)', url: 'https://creativecommons.org/licenses/by-nc-nd/4.0/' },
];

/**
 * Display name for a `licenseurl` value: the picker's label for a listed licence, a derived name for
 * any other Creative Commons URL (older versions, ported jurisdictions), or null for an unknown URL —
 * the caller then shows the URL itself. Scheme, `www.` and a trailing slash/`deed`/`legalcode` are
 * ignored when matching.
 */
export function licenseLabel(url: string): string | null {
  const norm = (u: string) =>
    u
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\/(www\.)?/, '')
      .replace(/\/(deed|legalcode)(\.[a-z-]+)?$/, '')
      .replace(/\/+$/, '');
  const n = norm(url);
  const listed = LICENSES.find((l) => norm(l.url) === n);
  if (listed) return listed.label;
  const cc = /^creativecommons\.org\/licenses\/([a-z-]+)\/(\d+(?:\.\d+)?)(?:\/([a-z]{2,5}))?$/.exec(n);
  if (cc && /^(by|by-sa|by-nd|by-nc|by-nc-sa|by-nc-nd)$/.test(cc[1]!)) {
    return `Creative Commons ${cc[1]!.toUpperCase()} ${cc[2]}${cc[3] ? ` (${cc[3]!.toUpperCase()})` : ''}`;
  }
  return null;
}

/** True for an absolute http(s) URL — the only kind a licence value is ever rendered as a link to. */
export function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export const MAX_KEYS = 100;
export const MAX_VALUES_PER_KEY = 200;
export const MAX_VALUE_LENGTH = 20_000;
/** IA metadata keys: lowercase letter first, then lowercase letters, digits, `_`, `-`. */
const KEY_RE = /^[a-z][a-z0-9_-]{0,63}$/;

export type MetadataValues = Record<string, string[]>;

/** `/metadata` gives a scalar for one value and an array for several — normalise to arrays. */
export function toValues(metadata: Record<string, string | string[]> | undefined): MetadataValues {
  const out: MetadataValues = {};
  for (const [key, value] of Object.entries(metadata ?? {})) {
    out[key] = Array.isArray(value) ? value.map(String) : [String(value)];
  }
  return out;
}

export function isEditableKey(key: string): boolean {
  return KEY_RE.test(key) && !PROTECTED_KEYS.has(key);
}

/**
 * Validate + normalise what the editor submitted: trims values, drops empty ones (a key left with no
 * values means "remove this key"), and rejects malformed or protected keys outright rather than
 * silently skipping them — a rejected save is clearer than a field that quietly did not stick.
 */
export function normalizeSubmission(
  input: unknown,
): { ok: true; values: MetadataValues } | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'metadata must be an object of field → values.' };
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > MAX_KEYS) return { ok: false, error: `Too many fields (max ${MAX_KEYS}).` };
  const values: MetadataValues = {};
  for (const [rawKey, rawValue] of entries) {
    const key = rawKey.trim();
    if (!KEY_RE.test(key)) {
      return {
        ok: false,
        error: `"${rawKey}" is not a valid field name (lowercase letters, digits, "_" and "-", starting with a letter).`,
      };
    }
    if (PROTECTED_KEYS.has(key)) {
      return { ok: false, error: `The "${key}" field cannot be edited here.` };
    }
    if (key in values) return { ok: false, error: `The "${key}" field appears twice.` };
    if (!Array.isArray(rawValue) || rawValue.some((v) => typeof v !== 'string')) {
      return { ok: false, error: `The "${key}" field must be a list of text values.` };
    }
    const cleaned = (rawValue as string[]).map((v) => v.trim()).filter((v) => v.length > 0);
    if (cleaned.length > MAX_VALUES_PER_KEY) {
      return { ok: false, error: `The "${key}" field has too many values (max ${MAX_VALUES_PER_KEY}).` };
    }
    if (cleaned.some((v) => v.length > MAX_VALUE_LENGTH)) {
      return { ok: false, error: `A "${key}" value is too long (max ${MAX_VALUE_LENGTH} characters).` };
    }
    values[key] = cleaned;
  }
  return { ok: true, values };
}

/**
 * The save path's rule for HTML fields: every value that is not already stored word for word is put
 * through `cleanDescriptionHtml`, so a request written by hand cannot store anything the editor
 * would not. A value identical to a stored one is left alone: it is not a change, and rewriting it
 * would alter descriptions the owner never touched.
 */
export function cleanHtmlValues(current: MetadataValues, next: MetadataValues): MetadataValues {
  const out: MetadataValues = { ...next };
  for (const key of Object.keys(next)) {
    if (!HTML_KEYS.has(key)) continue;
    const stored = new Set(current[key] ?? []);
    out[key] = next[key]!
      .map((v) => (stored.has(v) ? v : cleanDescriptionHtml(v).trim()))
      .filter((v) => v.length > 0);
  }
  return out;
}

export interface PatchOp {
  op: 'add' | 'remove';
  path: string;
  value?: string | string[];
}

export interface FieldChange {
  key: string;
  from: string[];
  to: string[];
}

/** RFC 6901 escaping for a JSON-Pointer reference token. */
function pointer(key: string): string {
  return `/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

function sameValues(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * Diff the submitted fields against the item's current metadata into a JSON-Patch over the engine's
 * flattened document (one value → scalar, several → array). Only CHANGED keys produce an op:
 *   - new or changed key → `add` (JSON-Patch `add` on an existing member replaces it);
 *   - key submitted empty that currently exists → `remove`.
 * A key that is absent from the submission is untouched — the editor only ever sends keys it shows.
 */
export function buildPatch(
  current: MetadataValues,
  next: MetadataValues,
): { ops: PatchOp[]; changes: FieldChange[] } {
  const ops: PatchOp[] = [];
  const changes: FieldChange[] = [];
  for (const [key, to] of Object.entries(next)) {
    if (!isEditableKey(key)) continue;
    const from = current[key] ?? [];
    if (sameValues(from, to)) continue;
    if (to.length === 0) {
      ops.push({ op: 'remove', path: pointer(key) });
    } else {
      ops.push({ op: 'add', path: pointer(key), value: to.length === 1 ? to[0]! : to });
    }
    changes.push({ key, from, to });
  }
  return { ops, changes };
}
