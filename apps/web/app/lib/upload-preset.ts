/**
 * Upload-form presets + shared enums (Phase 6, slice d).
 *
 * PURE + ISOMORPHIC. No Node built-ins, no server imports — imported by the server page
 * (`app/upload/page.tsx`), the client form (`app/upload/UploadForm.tsx`) and the proxy route.
 * This is the equivalent of archive.org's 2013 beta-uploader "preset metadata via URL query":
 * `/upload?title=…&collection=foo&subject=a&subject=b&mediatype=texts` prefills the form.
 */

/** Item mediatypes offered by the browser upload form (CONTRACT §6 MediaType, minus `collection`,
 *  which is created through the collection flow, not a plain upload). */
export const MEDIATYPES = [
  'texts',
  'movies',
  'audio',
  'image',
  'software',
  'data',
  'web',
] as const;
export type UploadMediaType = (typeof MEDIATYPES)[number];

export const VISIBILITIES = ['public', 'unlisted', 'private'] as const;
export type UploadVisibility = (typeof VISIBILITIES)[number];

export function isUploadMediaType(v: string): v is UploadMediaType {
  return (MEDIATYPES as readonly string[]).includes(v);
}

export function isUploadVisibility(v: string): v is UploadVisibility {
  return (VISIBILITIES as readonly string[]).includes(v);
}

/** Fully-resolved preset the form seeds its fields from. Single-valued fields are strings
 *  (empty = unset); repeated fields are arrays. Always safe to spread into form state. */
export interface UploadPreset {
  title: string;
  identifier: string;
  description: string;
  creator: string;
  date: string;
  mediatype: string;
  licenseurl: string;
  language: string;
  visibility: UploadVisibility;
  subjects: string[];
  collections: string[];
}

export const EMPTY_PRESET: UploadPreset = {
  title: '',
  identifier: '',
  description: '',
  creator: '',
  date: '',
  mediatype: '',
  licenseurl: '',
  language: '',
  visibility: 'public',
  subjects: [],
  collections: [],
};

/** A Next `searchParams` object (repeated keys arrive as arrays) or a URLSearchParams. */
export type QuerySource =
  | URLSearchParams
  | Record<string, string | string[] | undefined>;

function toURLSearchParams(src: QuerySource): URLSearchParams {
  if (src instanceof URLSearchParams) return src;
  const sp = new URLSearchParams();
  for (const [key, val] of Object.entries(src)) {
    if (val == null) continue;
    if (Array.isArray(val)) {
      for (const v of val) sp.append(key, v);
    } else {
      sp.append(key, val);
    }
  }
  return sp;
}

/** Split a comma-delimited list into trimmed, non-empty tokens (archive.org "Keywords" style). */
function splitList(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Parse URL-query presets into an {@link UploadPreset}. Mirrors the 2013 beta-uploader deep-link:
 *   - single-valued: `title`, `identifier`, `description`, `creator`, `date`, `language`
 *   - `mediatype`: accepted only if a known value (unknown → unset, so the select stays default)
 *   - `licenseurl` (also accepts the `license` alias)
 *   - `visibility`: public|unlisted|private (unknown → public)
 *   - repeatable: `subject` (also `keywords`) and `collection`. Each value may ALSO be a
 *     comma-separated list, so `?subject=a,b` and `?subject=a&subject=b` both yield `[a, b]`.
 * Order is preserved and duplicates are de-duplicated for the repeatable fields.
 */
export function parsePreset(src: QuerySource): UploadPreset {
  const sp = toURLSearchParams(src);
  const first = (k: string): string => (sp.get(k) ?? '').trim();
  const gatherMulti = (...keys: string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const key of keys) {
      for (const raw of sp.getAll(key)) {
        for (const token of splitList(raw)) {
          if (!seen.has(token)) {
            seen.add(token);
            out.push(token);
          }
        }
      }
    }
    return out;
  };

  const mediatype = first('mediatype');
  const visibility = first('visibility');
  return {
    title: first('title'),
    identifier: first('identifier'),
    description: first('description'),
    creator: first('creator'),
    date: first('date'),
    mediatype: isUploadMediaType(mediatype) ? mediatype : '',
    licenseurl: first('licenseurl') || first('license'),
    language: first('language'),
    visibility: isUploadVisibility(visibility) ? visibility : 'public',
    subjects: gatherMulti('subject', 'subjects', 'keywords'),
    collections: gatherMulti('collection', 'collections'),
  };
}
