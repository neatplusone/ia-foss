import { isStaffRole, type MetadataMap } from '@ia-foss/core';
import type { VerifiedKeypair } from '../ias3/auth.js';
import type { ItemRepository } from '../repo/types.js';

/**
 * Collections every archive starts with, and who may put an item into a collection.
 *
 * A collection is an item of mediatype `collection`; an item belongs to one by naming its
 * identifier in its multivalued `collection` metadata (CONTRACT §6.1). archive.org gives every
 * kind of upload a "community" collection anyone may add to (`opensource`, `opensource_audio`, …);
 * the same identifiers are used here, so an item imported from or sent to archive.org lands in the
 * matching collection on both sides.
 */
export interface DefaultCollection {
  identifier: string;
  title: string;
  description: string;
}

export const COMMUNITY_COLLECTIONS: readonly DefaultCollection[] = [
  {
    identifier: 'opensource',
    title: 'Community Texts',
    description: 'Books, documents and other texts uploaded by members of this archive.',
  },
  {
    identifier: 'opensource_audio',
    title: 'Community Audio',
    description: 'Music, recordings and other audio uploaded by members of this archive.',
  },
  {
    identifier: 'opensource_movies',
    title: 'Community Video',
    description: 'Films and other video uploaded by members of this archive.',
  },
  {
    identifier: 'opensource_image',
    title: 'Community Images',
    description: 'Photographs, artwork and other images uploaded by members of this archive.',
  },
  {
    identifier: 'open_source_software',
    title: 'Community Software',
    description: 'Programs, games and other software uploaded by members of this archive.',
  },
  {
    identifier: 'opensource_media',
    title: 'Community Data',
    description: 'Data sets and everything else uploaded by members of this archive.',
  },
];

/** The community collection for each kind of item (the identifiers archive.org uses). */
export const COMMUNITY_BY_MEDIATYPE: Readonly<Record<string, string>> = {
  texts: 'opensource',
  audio: 'opensource_audio',
  movies: 'opensource_movies',
  image: 'opensource_image',
  software: 'open_source_software',
  data: 'opensource_media',
  web: 'opensource_media',
};

const COMMUNITY_IDS: ReadonlySet<string> = new Set(COMMUNITY_COLLECTIONS.map((c) => c.identifier));

export function isCommunityCollection(identifier: string): boolean {
  return COMMUNITY_IDS.has(identifier);
}

/** Where an item of this kind goes when its uploader names no collection. */
export function communityCollectionFor(mediatype: string | undefined): string {
  return COMMUNITY_BY_MEDIATYPE[mediatype ?? 'data'] ?? 'opensource_media';
}

/**
 * Create the community collections that do not exist yet. An identifier that is already taken —
 * by a collection someone has edited, or by anything else — is left exactly as it is. The new
 * collections belong to no account, so only staff can change them. Returns what was created.
 */
export async function ensureDefaultCollections(repo: ItemRepository): Promise<string[]> {
  const created: string[] = [];
  for (const c of COMMUNITY_COLLECTIONS) {
    if (await repo.getItem(c.identifier)) continue;
    await repo.ensureItem({
      identifier: c.identifier,
      mediatype: 'collection',
      visibility: 'public',
      metadata: { title: [c.title], description: [c.description] },
      createIfAbsent: true,
    });
    created.push(c.identifier);
  }
  return created;
}

/**
 * For a brand-new item: the metadata to store, with the community collection for its kind filled
 * in when the uploader named no collection. A new collection is never put anywhere by default.
 */
export function withDefaultCollection(metadata: MetadataMap): MetadataMap {
  const named = (metadata['collection'] ?? []).some((v) => v.trim() !== '');
  const mediatype = metadata['mediatype']?.[0];
  if (named || mediatype === 'collection') return metadata;
  return { ...metadata, collection: [communityCollectionFor(mediatype)] };
}

/**
 * The collections in `wanted` this account may NOT put an item into. Allowed: any collection for
 * staff; the community collections for everyone; otherwise only a collection the account itself
 * created. Values the item already carries (`already`) are never questioned, so an imported item
 * that names collections from elsewhere can still be edited by its owner.
 */
export async function refusedCollections(
  repo: ItemRepository,
  principal: Pick<VerifiedKeypair, 'userId' | 'role'>,
  wanted: readonly string[] | undefined,
  already: readonly string[] = [],
): Promise<string[]> {
  if (!wanted?.length || isStaffRole(principal.role)) return [];
  const refused: string[] = [];
  for (const id of new Set(wanted)) {
    if (already.includes(id)) continue;
    const target = await repo.getItem(id);
    // A community collection is open to everyone only while it is the archive's own (owned by
    // nobody). If that name was taken by a member's item before these collections existed, it is
    // treated like any other item of theirs.
    if (isCommunityCollection(id) && target?.mediatype === 'collection' && target.createdById == null) continue;
    const own =
      target != null &&
      target.mediatype === 'collection' &&
      typeof principal.userId === 'string' &&
      principal.userId !== '' &&
      target.createdById === principal.userId;
    if (!own) refused.push(id);
  }
  return refused;
}

/** The sentence shown when a collection is refused (the same whether it exists or not). */
export function refusedCollectionMessage(refused: readonly string[]): string {
  return (
    `You cannot add items to ${refused.map((c) => `"${c}"`).join(', ')}. ` +
    'You can add items to collections you created and to the community collections.'
  );
}
