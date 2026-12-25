/**
 * Creating a collection from the browser (/create-collection → POST /api/collections).
 *
 * PURE + ISOMORPHIC: no Node built-ins and no server imports, so the client form and the route
 * share one set of rules. A collection is an ordinary item of mediatype `collection`; items join
 * it by naming its identifier in their `collection` field.
 */
import { cleanDescriptionHtml } from './description-clean';

/** Same rule as any other item identifier (CONTRACT §1/§6), minus the `@` account form. */
export const COLLECTION_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,99}$/;

/** Names the site itself answers on (mirrors the items service's reserved list). */
const RESERVED = new Set([
  'search',
  'details',
  'download',
  'compress',
  'view_archive',
  'metadata',
  'services',
  'account',
  'web',
  'cdx',
  'advancedsearch',
  'admin',
  'api',
  'internal',
]);

export const MAX_TITLE_LENGTH = 200;
export const MAX_DESCRIPTION_LENGTH = 20_000;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** Picture formats a collection image may be (the ones the site shows as a thumbnail). */
export const IMAGE_EXTENSIONS: readonly string[] = ['jpg', 'jpeg', 'png', 'gif', 'webp'];
export const IMAGE_ACCEPT = 'image/jpeg,image/png,image/gif,image/webp';

/** The collections every archive has; anyone may add their items to these. */
export const COMMUNITY_COLLECTIONS: readonly { identifier: string; title: string }[] = [
  { identifier: 'opensource', title: 'Community Texts' },
  { identifier: 'opensource_audio', title: 'Community Audio' },
  { identifier: 'opensource_movies', title: 'Community Video' },
  { identifier: 'opensource_image', title: 'Community Images' },
  { identifier: 'open_source_software', title: 'Community Software' },
  { identifier: 'opensource_media', title: 'Community Data' },
];

const COMMUNITY_BY_MEDIATYPE: Readonly<Record<string, string>> = {
  texts: 'opensource',
  audio: 'opensource_audio',
  movies: 'opensource_movies',
  image: 'opensource_image',
  software: 'open_source_software',
};

/** The community collection an upload of this type goes into when it names none. */
export function communityCollectionFor(mediatype: string): { identifier: string; title: string } {
  const id = COMMUNITY_BY_MEDIATYPE[mediatype] ?? 'opensource_media';
  return COMMUNITY_COLLECTIONS.find((c) => c.identifier === id)!;
}

/**
 * An identifier suggested from a title: lowercase letters and digits joined by single hyphens
 * ("Old Radio Shows!" → "old-radio-shows"). Empty when the title has nothing usable.
 */
export function suggestIdentifier(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)
    .replace(/-+$/g, '');
}

/** Why an identifier cannot be used, or null when it can. */
export function identifierProblem(identifier: string): string | null {
  if (!COLLECTION_IDENTIFIER_RE.test(identifier)) {
    return 'Use 3 to 100 letters, digits, dots, hyphens or underscores for the identifier, starting with a letter or digit.';
  }
  if (RESERVED.has(identifier.toLowerCase())) {
    return `"${identifier}" is a name the site uses itself. Choose another identifier.`;
  }
  return null;
}

export function imageExtension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

/** Why a chosen picture cannot be used, or null when it can. */
export function imageProblem(image: { name: string; size: number }): string | null {
  if (!IMAGE_EXTENSIONS.includes(imageExtension(image.name))) {
    return 'The image must be a JPEG, PNG, GIF or WebP picture.';
  }
  if (image.size > MAX_IMAGE_BYTES) return 'The image is too large (the most is 10 MB).';
  if (image.size === 0) return 'The image file is empty.';
  return null;
}

export interface CollectionInput {
  title: string;
  identifier: string;
  description: string;
}

/**
 * Check + tidy what the form sent. The identifier defaults to one suggested from the title.
 * Returns the first problem as a sentence a person can act on.
 */
export function validateCollection(input: {
  title?: string;
  identifier?: string;
  description?: string;
}): { ok: true; value: CollectionInput } | { ok: false; error: string } {
  const title = (input.title ?? '').trim();
  if (!title) return { ok: false, error: 'Give your collection a title.' };
  if (title.length > MAX_TITLE_LENGTH) {
    return { ok: false, error: `The title is too long (the most is ${MAX_TITLE_LENGTH} characters).` };
  }
  const identifier = (input.identifier ?? '').trim() || suggestIdentifier(title);
  if (!identifier) {
    return { ok: false, error: 'Enter an identifier for your collection.' };
  }
  const problem = identifierProblem(identifier);
  if (problem) return { ok: false, error: problem };
  // HTML from the formatting editor: only what the collection page shows is kept.
  const description = cleanDescriptionHtml((input.description ?? '').trim()).trim();
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    return {
      ok: false,
      error: `The description is too long (the most is ${MAX_DESCRIPTION_LENGTH.toLocaleString('en-US')} characters).`,
    };
  }
  return { ok: true, value: { title, identifier, description } };
}
