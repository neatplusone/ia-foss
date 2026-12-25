/**
 * The collections an imported item says it belongs to.
 *
 * An item copied from archive.org names its collections by identifier (`hifidelity`). Unless a
 * collection of that name exists here, a reader sees only the identifier, and its link leads
 * nowhere. So after an import, each collection that is not here yet is recorded: an empty
 * collection carrying archive.org's title and description for it. Its members are whatever items
 * here name it, as with any collection. Nothing of its files or of its other items is copied.
 *
 * A collection that already exists here is never touched, whoever made it. One request to
 * archive.org per missing collection, a short wait at most, and no failure here fails the import.
 *
 * The record belongs to the account that imported, and takes that import's visibility. So the
 * collection of a privately imported item stays private until its owner says otherwise, even when
 * a public item naming it is imported later. An operator can turn the whole thing off
 * (`IA_IMPORT_COLLECTIONS=off`).
 */
import type { MetadataMap, Visibility } from '@ia-foss/core';
import type { ItemRepository } from '../repo/types.js';
import {
  ARCHIVE_ORG_BASE,
  allowedOrDefault,
  fetchIaMetadata,
  mapIaMetadata,
  type FetchFn,
} from './iaImport.js';

/** No item is in more collections than this that matter; the rest are left as identifiers. */
export const MAX_COLLECTIONS_RECORDED = 12;

/** What is kept of archive.org's description of a collection. */
const KEPT = ['title', 'description', 'subject', 'creator', 'publicdate', 'addeddate'] as const;

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{2,99}$/;

export interface RecordCollectionsOptions {
  /** Who the new collection records belong to (the account the import ran for). */
  createdById: string;
  /** The visibility the import gave its item; a new collection record gets the same. */
  visibility: Visibility;
  fetchImpl?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  /** Names that must never become items here (routes of the site and the like). */
  reserved?: ReadonlySet<string>;
  /** The longest all of it may take (default one minute). */
  budgetMs?: number;
}

/** Records the missing ones among `collections`; returns the identifiers it created. */
export async function recordCollections(
  repo: ItemRepository,
  collections: readonly string[],
  options: RecordCollectionsOptions,
): Promise<string[]> {
  const made: string[] = [];
  const wanted = [...new Set(collections.map((c) => c.trim()).filter((c) => IDENTIFIER.test(c)))].slice(
    0,
    MAX_COLLECTIONS_RECORDED,
  );
  // All of it within a minute: an import is not held up by archive.org being slow about names.
  const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(options.budgetMs ?? 60_000)]);
  for (const identifier of wanted) {
    if (signal.aborted) break;
    if (options.reserved?.has(identifier.toLowerCase())) continue;
    try {
      if (await repo.getItem(identifier)) continue;
      const meta = await fetchIaMetadata(identifier, {
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.sleep ? { sleep: options.sleep } : {}),
        signal,
        maxRetries: 1,
        timeoutMs: 15_000,
        patienceMs: 5_000,
      });
      if (signal.aborted) break; // stopped while asking: nothing is written after a stop
      const mapped = mapIaMetadata(meta);
      // Only what archive.org itself calls a collection, under the name that was asked for.
      if (mapped.mediatype !== 'collection' || mapped.identifier !== identifier) continue;
      const metadata: MetadataMap = {};
      for (const key of KEPT) {
        const values = mapped.metadata[key];
        if (values?.length) metadata[key] = values;
      }
      await repo.ensureItem({
        identifier,
        mediatype: 'collection',
        visibility: allowedOrDefault(options.visibility),
        createdById: options.createdById,
        // created, or nothing: one that appeared in the meantime (anyone's) is left exactly as it is
        onlyIfAbsent: true,
        metadata: {
          ...metadata,
          'x-archive-source': [ARCHIVE_ORG_BASE],
          'x-archive-source-identifier': [identifier],
        },
        createIfAbsent: true,
      });
      made.push(identifier);
    } catch {
      /* not there, not reachable, or taken meanwhile: the identifier stays an identifier */
    }
  }
  return made;
}
