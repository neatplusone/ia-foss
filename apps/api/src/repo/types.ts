import {
  IdentifierSchema,
  type DeriveStatus,
  type MediaType,
  type MetadataMap,
  type Visibility,
} from '@ia-foss/core';
import type { FileMeta } from './fileMeta.js';

/**
 * ITEMS repository interface (CONTRACT §6). Deliberately narrow: only what the ias3 +
 * native-API wire routes need this milestone. Designed to slot a Prisma-backed
 * implementation (`packages/db`) behind the same surface later — no route touches the DB
 * directly. The in-memory implementation (`repo/memory.ts`) is the test/dev double.
 *
 * Overwrite semantics (CONTRACT §6.2, D24): a re-PUT of an existing filename creates
 * `revision = max+1` in state `uploading`, then the current-revision pointer flips to it
 * only after the blob is sealed/verified. `putFileRevision` here performs the seal+flip
 * atomically against the in-memory store (the DB impl will do it in one transaction).
 */

export interface StoredRevision {
  /**
   * The revision's persistent id (`file_revision.id`). Present on revisions read back from a repo;
   * the derive worker uses it as the `derivedFromId` parent link when it commits a derivative, and
   * as the DeriveTask `inputRevision`. Optional so a caller constructing a bare revision descriptor
   * (none currently) need not synthesize one.
   */
  id?: string;
  revision: number;
  source: 'original' | 'derivative';
  sha256: string;
  md5: string;
  sha1: string;
  size: bigint;
  format?: string;
  mtime?: Date;
  /** Descriptive fields kept from an import (track title, length, ...); absent when there are none. */
  fileMeta?: FileMeta;
  /**
   * Parent FileRevision id when this revision is a DERIVATIVE (`file_revision.derivedFromId`, D24
   * derive lineage). Absent on an original. Read side of {@link PutRevisionInput.derivedFromId}, so
   * the derive link set on commit is visible to `/metadata` and to tests.
   */
  derivedFromId?: string;
  state: 'uploading' | 'complete' | 'darked';
  createdAt: Date;
}

export interface StoredFile {
  filename: string;
  currentRevision?: StoredRevision;
  revisions: StoredRevision[];
  /**
   * Per-file download counter (`items.item_file.downloadCount`). Only incremented when the operator
   * enables `config.stats.downloads`; otherwise it stays 0. Surfaced per-file on `/metadata/{id}`.
   */
  downloadCount: number;
}

export interface StoredItem {
  identifier: string;
  mediatype: MediaType;
  /** Nobody chose the mediatype: it is worked out again from the item's own files as they change. */
  mediatypeGuessed?: boolean;
  state: 'draft' | 'active' | 'darked';
  visibility: Visibility;
  /**
   * Moderation darken marker (`items.item.darkenedAt`, D27). `null` = live; a Date = the item is
   * DARKENED and every ITEMS read path returns `451 Unavailable For Legal Reasons` (download /
   * metadata / compress / ias3 GET) and it is excluded from search/browse/collection listings
   * (treated like non-public in the repo filters). PER-ITEM: the marker is keyed on THIS item's id
   * and is never auto-propagated to other items sharing an identical payload/blob (content-wide
   * exclusion is a separate, explicit action). Maintained in-step with the moderation Takedown's
   * uphold/revert (web `lib/moderation`), like the reviewCount/favoriteCount denormalization.
   */
  darkenedAt: Date | null;
  /**
   * Owning user (`items.item.createdById` → `auth.user.id`). Undefined for items with no
   * recorded creator (legacy / created by a non-user key). The subject of the mutation
   * ownership check (addendum §SESSION-01).
   */
  createdById?: string;
  /**
   * Uploading user's display identity, resolved from `createdBy` (`items.item.createdById` →
   * `auth.user`). Undefined when the item has no creator (serialized as `uploader: null`). Lets the
   * web link "Uploaded by {name}" → `/details/@{username}`. `username` is null for pre-handle users.
   */
  createdBy?: { name: string; username: string | null };
  /**
   * Engagement counters (`items.item.viewCount/favoriteCount/downloadCount`), denormalized for cheap
   * display. Only incremented when the matching `config.stats.*` toggle is on; 0 otherwise.
   */
  viewCount: number;
  favoriteCount: number;
  downloadCount: number;
  metadata: MetadataMap;
  files: Map<string, StoredFile>;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Whether an item is DARKENED (moderation 451). The single predicate every ITEMS read path shares,
 * so "darkened ⇒ 451" is enforced identically on download / metadata / compress / ias3 GET. Keyed
 * purely on THIS item's `darkenedAt` marker (D27 — no payload/blob fan-out).
 */
export function isDarkened(item: Pick<StoredItem, 'darkenedAt'>): boolean {
  return item.darkenedAt != null;
}

/** One `audit_log` row, written by a repo method together with the change it describes. */
export interface AuditEntry {
  actor: string;
  action: string;
  detail: Record<string, unknown>;
}

/**
 * Who is making a change, for the rules that apply when it is staff changing someone else's item.
 * Whether it is someone else's is decided under the item-row lock, from the owner at that moment.
 */
export interface Editor {
  /** The account behind the key (null for a key with no account). */
  userId: string | null;
  /** The key used, named in the record when there is no account. */
  accessKey: string;
}

/** Options for `deleteFile`. */
export interface DeleteFileOptions {
  /** Delete only while the item still belongs to this account (decided under the item-row lock). */
  onlyIfOwnedBy?: string | null;
  /** Staff deleting from someone else's item is recorded with the delete. */
  editor?: Editor;
}

/** How much of an item to load. */
export interface ItemLoadOptions {
  /**
   * Load only the files with these names; the rest of the item (metadata, owner, state) is whole.
   * For a caller that needs one file of an item that may hold thousands: an upload into an item
   * of 13,000 files read all of them, and every revision of each, twice per file sent.
   */
  onlyFiles?: readonly string[];
  /**
   * Each file's `revisions` holds only what a reader of the current files needs: the revisions a
   * current derivative was made from (the lock rule follows them). For `/metadata`, which rclone
   * fetches once or twice for every file it sends: loading every revision of an item of 31,000
   * files took 5 s, and 17 s with a few at once.
   */
  currentOnly?: boolean;
}

export interface EnsureItemInput {
  identifier: string;
  /** What to load of the item returned (see ItemLoadOptions). */
  onlyFiles?: readonly string[];
  mediatype?: MediaType;
  /**
   * Item visibility, persisted to the `items.item.visibility` COLUMN — NEVER stored as an
   * ordinary metadata row (addendum §SESSION-03). On CREATE the column is set from this value
   * (default `public`), ATOMICALLY with the `createdById` ownership stamp below, so a new
   * private item is created private+owned in one step and is never transiently public. On an
   * EXISTING item a provided value UPDATES the column (an authenticated visibility change,
   * authorized by the route); `undefined` leaves the current visibility untouched, so a plain
   * file PUT never alters it. The wire transport is the dedicated `x-archive-visibility`
   * header, decoded + enum-validated by the route (never `x-archive-meta*`).
   */
  visibility?: Visibility;
  /**
   * Owner to stamp (`items.item.createdById`) — applied ONLY when the item is created, NEVER
   * overwritten on a later merge (addendum §SESSION-01). Set from the verified keypair's
   * `userId` on an authenticated create.
   */
  createdById?: string;
  /** Item-level metadata to set/merge (from `x-archive-meta*` headers). */
  metadata?: MetadataMap;
  /**
   * When set, an item that ALREADY exists is touched only if this account created it; otherwise
   * {@link ItemNotOwnedError} is thrown and nothing is written. Decided inside the same
   * transaction as the write, so an item created by someone else a moment earlier is safe.
   */
  onlyIfOwnedBy?: string;
  /**
   * Who is writing. When the item is not theirs (staff), a change that would unlock a file —
   * take a name off `locked-file` while it, or a copy made from it, is in the item — is refused
   * ({@link StaffUnlockError}), and the change is recorded under their name with the write.
   */
  editor?: Editor;
  /**
   * Collections this write ADDS must still exist when it is made (a member that is not staff may
   * only add to existing collections; one deleted meanwhile is refused, {@link CollectionGoneError}).
   */
  collectionsMustExist?: boolean;
  /**
   * Create, or do nothing: an item that already exists (whoever made it, this account included)
   * is left exactly as it is and {@link ItemExistsError} is thrown. Decided with the write, so an
   * item created a moment earlier is never merged into or made visible by this call.
   */
  onlyIfAbsent?: boolean;
  createIfAbsent: boolean;
}

export interface FillRevisionDetailsInput {
  identifier: string;
  filename: string;
  mtime?: Date;
  fileMeta?: FileMeta;
}

/** Files' own metadata changed by a metadata write (`-target files/<name>`). */
export interface PatchFileMetaInput {
  identifier: string;
  /**
   * In order, under the item's row lock, each given the file's current own metadata as it is then
   * and returning what it becomes (undefined: none). A throw undoes the whole write.
   */
  changes: { filename: string; apply: (current: FileMeta | undefined) => FileMeta | undefined }[];
  /** Only while the item still belongs to this account (as for ensureItem). */
  onlyIfOwnedBy?: string | null;
  /** Staff changing someone else's item leave a record, as for the item's metadata. */
  editor?: Editor;
}

export interface PutRevisionInput {
  identifier: string;
  filename: string;
  source?: 'original' | 'derivative';
  sha256: string;
  md5: string;
  sha1: string;
  size: bigint;
  format?: string;
  mtime?: Date;
  /** Descriptive fields kept from an import (see `repo/fileMeta.ts`); only its allow-listed keys are stored. */
  fileMeta?: FileMeta;
  /**
   * Parent FileRevision id (`file_revision.derivedFromId` self-relation) when this revision is a
   * DERIVATIVE produced from another revision (D24 derive lineage; four-identity digest model
   * D14′ — a derivative is its own payload, never a dedup of the parent). Set by the derive worker
   * to the ORIGINAL's revision id so `/metadata` + a future re-derive can walk original→derivatives.
   * Absent for an ordinary original upload. Ignored unless `source === 'derivative'`.
   */
  derivedFromId?: string;
  /**
   * Quota accounting context (ias3 upload path, addendum §SESSION-04). Absent ⇒ NO quota accounting
   * (the importer, a derivative publish, or an unowned/legacy item). When present, the seal is
   * committed ATOMICALLY with the owner's quota: under the per-user quota row lock the repo
   * re-checks the ACTUAL sealed size against the cap (committed-truth + other reservations + this
   * file's growth ≤ cap) and, if it fits, commits the revision AND reconciles `storageBytes`
   * (= Σ of the owner's item sizes) and consumes this upload's staged reservation — all in one
   * transaction. If it does NOT fit, the whole transaction throws {@link QuotaExceededError} and
   * rolls back: no revision is committed and the reservation is left for the route to release.
   */
  quota?: QuotaCommitContext;
  /**
   * Who is uploading, for an upload through the S3-like API. When it is staff and the item is not
   * theirs (decided under the item-row lock), a record of the upload is written with the revision.
   * Absent for imports and derived files: nothing is recorded.
   */
  editor?: Editor;
  /**
   * The account that sent the bytes, when not the editor's (an import, on behalf of the account
   * that asked for it). Defaults to `editor.userId`. Recorded on the revision: whether a WARC's
   * pages may go into the web archive depends on it.
   */
  uploadedById?: string | null;
  /**
   * Added from the website's file editor: under the item-row lock, refuse (AddedNameError) a name
   * whose current file the archive made from another, or a file/folder clash (`addedFileConflict`).
   * The website checks before sending; this catches a change made while the file was on its way.
   * Absent for ia / rclone uploads, which keep S3's rules.
   */
  checkAdded?: boolean;
}

/** Charge an upload's logical bytes to its item owner (addendum §SESSION-04). */
export interface QuotaCommitContext {
  /** The item OWNER being charged (`items.item.createdById`). */
  userId: string;
  /** `maxStorageBytesPerUser` (0 = unlimited). */
  cap: number;
  /** This upload's outstanding staged reservation, consumed on a successful commit (0n if none). */
  reservedCharge: bigint;
}

/** Thrown by `putFileRevision` when the ACTUAL sealed size would push the owner over their storage
 *  cap at commit time. The ias3 route maps it to an IA S3-XML over-quota error (403), never a 500. */
export class QuotaExceededError extends Error {
  constructor(message = 'Account storage quota exceeded.') {
    super(message);
    this.name = 'QuotaExceededError';
  }
}

/**
 * Thrown by the repo mutation methods (`putFileRevision` / `deleteFile` / `ensureItem`) when the
 * target item is DARKENED (moderation 451). The write is frozen so a legally-darkened item cannot be
 * mutated by its uploader (file PUT/DELETE, bucket make, metadata/visibility PUT, POST /metadata).
 * Enforced INSIDE the mutation transaction under the item-row lock, so an upload begun before an
 * uphold cannot commit after it (the darken set by the moderation uphold wins the row lock). The only
 * path that may still clear the marker is the moderator REVERT (web `lib/moderation`), which writes
 * `item.darkenedAt` directly and never goes through these repo methods. The ias3 route maps this to an
 * S3-XML 451; the native /metadata write maps it to the 451 legal tombstone. */
/** `ensureItem` with `onlyIfOwnedBy`: the item exists and belongs to another account. */
export class ItemNotOwnedError extends Error {
  constructor(message = 'This item belongs to another account.') {
    super(message);
    this.name = 'ItemNotOwnedError';
  }
}

/** Staff tried to take a lock off someone else's file. Nothing was written. */
export class StaffUnlockError extends Error {
  constructor(message = 'only the person who uploaded this item can unlock its files') {
    super(message);
    this.name = 'StaffUnlockError';
  }
}

/** A collection being added was deleted while the change was on its way. Nothing was written. */
export class CollectionGoneError extends Error {
  constructor(readonly collections: string[]) {
    super(`collection no longer exists: ${collections.join(', ')}`);
    this.name = 'CollectionGoneError';
  }
}

/** `putFileRevision` with `checkAdded`: the name cannot be added (message in plain words); nothing was kept. */
export class AddedNameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AddedNameError';
  }
}

/** `ensureItem` with `onlyIfAbsent`: the item already exists; nothing was written. */
export class ItemExistsError extends Error {
  constructor(message = 'An item of this name already exists.') {
    super(message);
    this.name = 'ItemExistsError';
  }
}

/**
 * An item under this name was deleted a short while ago. The name stays unused for
 * {@link DELETED_NAME_HELD_MS}, so a link to a file of the deleted item (they last an hour at most)
 * can never open a file of a new item that took its name.
 */
export const DELETED_NAME_HELD_MS = 2 * 60 * 60 * 1000;
export class IdentifierHeldError extends Error {
  constructor(message = 'An item with this name was deleted a short while ago. The name can be used again in a couple of hours.') {
    super(message);
    this.name = 'IdentifierHeldError';
  }
}

/** The stored content a new file was about to point at was removed in the meantime; try again. */
export class ContentGoneError extends Error {
  constructor(message = 'The uploaded content is no longer in storage. Please upload the file again.') {
    super(message);
    this.name = 'ContentGoneError';
  }
}

export class ItemDarkenedError extends Error {
  constructor(message = 'This item is darkened and cannot be modified.') {
    super(message);
    this.name = 'ItemDarkenedError';
  }
}

/** Request to stage a storage reservation for an in-flight upload (addendum §SESSION-04). */
export interface StorageReservationRequest {
  /** The item OWNER being charged (`items.item.createdById`). */
  userId: string;
  /** `maxStorageBytesPerUser` (0 = unlimited). */
  cap: number;
  /** `maxUploadBytes` per-file cap (0 = unlimited) — bounds the stream abort ceiling. */
  maxUploadBytes: number;
  /** The file's current complete-revision size (the overwrite credit); 0n for a new filename. */
  currentRevisionSize: bigint;
  /** Declared `content-length`, or null when unknown (chunked transfer-encoding). */
  declaredSize: bigint | null;
}

export interface StorageReservation {
  /** False ⇒ the upload would exceed the cap; nothing was reserved (route rejects before sealing). */
  ok: boolean;
  /** Bytes reserved — released on failure / consumed on commit. */
  charge: bigint;
  /** Hard byte ceiling the staged blob may reach before it MUST be aborted; null = no practical cap. */
  streamCap: number | null;
}

export interface UserStorageUsage {
  /** Committed logical bytes (`Quota.storageBytes` cache == Σ of the owner's item sizes). */
  committedBytes: bigint;
  /** Outstanding staged reservations for in-flight uploads. */
  reservedBytes: bigint;
}

/**
 * Minimal search query (CONTRACT §6, /advancedsearch.php). The wire `q` is parsed by the
 * route into this structured form; the repo applies authz + filtering + data access so no
 * route touches the DB directly. Anonymous callers (the only v1 caller) see only
 * `visibility=public` + `state=active` items — authz BEFORE the `rows` limit (§6/§4, D16′).
 */
/**
 * Result ordering (IA `sort`). v1 supports the two fields that have real backing data:
 * `downloads` (the IA download counter metadata) and `addeddate` (the item's creation time,
 * IA's `publicdate`/`addeddate`). Applied BEFORE the `rows` limit so "top N" is the global
 * top N, not just the first page reordered. Absent ⇒ ranked relevance (text) or identifier
 * (browse). IA's `-week`/`titleSorter` etc. have no backing here and fall back to the default.
 */
export type SortField = 'downloads' | 'addeddate';
export interface SearchSort {
  field: SortField;
  dir: 'asc' | 'desc';
}

/** The metadata keys a query may filter on by value. */
export const FIELD_CLAUSE_KEYS = ['subject', 'creator', 'language'] as const;
export interface FieldClause {
  key: (typeof FIELD_CLAUSE_KEYS)[number];
  value: string;
}
/** Most field clauses one query may carry; more than this matches nothing (each costs a lookup). */
export const MAX_FIELD_CLAUSES = 8;
/** Trim exactly the characters the SQL path trims (space, tab, newline, CR, FF, VT). */
export function trimField(value: string): string {
  return value.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, '');
}
/**
 * The topics one `subject` value holds. archive.org lets a value carry several, separated by `;`
 * (`BBC Click; tech show;`), and shows, finds and counts each on its own; so do we. Trimmed, blanks
 * dropped, each topic once, in the order written. The SQL paths split the same way
 * (`string_to_array(value, ';')`, trimmed with {@link trimField}'s characters).
 */
export function subjectParts(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    for (const part of v.split(';')) {
      const t = trimField(part);
      if (t && !out.includes(t)) out.push(t);
    }
  }
  return out;
}
/** The value filters every search path applies identically. */
export type MetaFilters = Pick<SearchQuery, 'collection' | 'fields' | 'year'>;

export interface SearchQuery {
  /** `mediatype:<x>` clause. Undefined = any mediatype. */
  mediatype?: string;
  /**
   * `collection:<id>` clauses: keep only items whose multivalued `collection` metadata contains
   * EVERY listed id (membership is metadata, not a table — CONTRACT §6.1). Repeated
   * `collection:` clauses in the query AND together. Undefined/empty = any.
   */
  collection?: string[];
  /**
   * `uploader:<userId>` clause: keep only items whose `createdById` equals this user id. The web
   * resolves a profile `username`→`userId`, then queries `uploader:{id}` to build the user's upload
   * grid. Combines (ANDs) with the other clauses. Undefined = any uploader.
   */
  uploader?: string;
  /**
   * `subject:"x"` / `creator:"x"` / `language:x` clauses (archive.org field queries): keep only
   * items with a metadata value for that key equal to the given one, ignoring letter case. Every
   * clause must hold (AND). Undefined/empty = any.
   */
  fields?: FieldClause[];
  /** `year:1999` clause: the item's derived year ({@link facetFieldsFromMetadata}) equals this. */
  year?: number;
  /** Free-text term; case-insensitive "contains" against identifier + title (v1). */
  text?: string;
  /**
   * Also put the short plain-text {@link SearchDoc.description} on each doc. Off unless asked for
   * (advancedsearch `fl[]=description`), so a search that does not show it never reads it.
   */
  withDescription?: boolean;
  /** Result ordering. Undefined ⇒ relevance (text) / identifier (browse). */
  sort?: SearchSort;
  /** Max docs to return (IA `rows`, default 50). numFound still reflects total matches. */
  rows: number;
  /** Row offset into the ORDERED match set (IA `start`, default 0) — the advancedsearch page offset.
   *  Applied AFTER sort/authz, BEFORE the `rows` limit; `numFound` stays the full match count. */
  start?: number;
}

/**
 * THE single effective-downloads policy (REINSPECT-03), applied identically in every path that
 * displays or orders by the download count — the SQL projection + ORDER BY (`prisma.ts`), the
 * ordinary ORM browse (`prisma.ts`), and the in-memory repo (`memory.ts`) — so the number a row
 * SHOWS is always the number it is RANKED by. Three rules:
 *   - accepted syntax: digits only (`^[0-9]+$`). A `Number()`-parseable but non-integer form like
 *     `'1e3'`, `'12.5'`, `'0x10'`, or a signed/space value is REJECTED (it falls back), matching the
 *     SQL regex guard — so display and sort never diverge on what counts as a valid metadata count.
 *   - multivalue selection: the FIRST authored value (`metadata['downloads'][0]` / lowest `idx`),
 *     consistently — NOT `MAX()`.
 *   - fallback: the live `download_count` column when the metadata is absent or invalid.
 * Keep this the ONLY definition; the SQL `EFFECTIVE_DOWNLOADS_SQL` fragment mirrors it exactly.
 */
const DOWNLOADS_DIGITS = /^[0-9]+$/;
export function effectiveDownloads(
  metaFirstValue: string | null | undefined,
  liveColumn: number,
): number {
  if (metaFirstValue != null && DOWNLOADS_DIGITS.test(metaFirstValue)) {
    return Number(metaFirstValue);
  }
  return liveColumn;
}

export interface SearchDoc {
  identifier: string;
  title: string;
  mediatype: string;
  /**
   * IA download counter — the effective-downloads value (see `effectiveDownloads`): the imported
   * `downloads` metadata when it is the FIRST authored value AND digits-only, else the live
   * `item.downloadCount` column so a fresh upload's counted downloads still surface. This is the
   * SAME value `sort=downloads` orders by (display == sort key). Present as a number (0 when neither
   * source has a value).
   */
  downloads?: number;
  /** Live engagement counts (`item.viewCount`/`favoriteCount`) for the profile grid + search UI. */
  views: number;
  favorites: number;
  /**
   * The item's ARCHIVED timestamp (RFC3339/ISO), projected onto the profile-grid docs so the web's
   * Uploads list/compact views can show an "Archived" column (archive.org parity). Resolved from the
   * IA `addeddate` metadata, else `publicdate`, else the item's creation time (`item.createdAt`).
   * Only the profile fetch paths (advancedsearch `uploader:<id>` + the authed `/services/my-items`)
   * project it; other search surfaces (full-text/scrape raw-SQL) leave it undefined.
   */
  addeddate?: string;
  /**
   * OPTIONAL facetable fields, read verbatim from item metadata and MULTIVALUED (preserved as the
   * authored order) — projected onto the profile-grid doc so the web can group an uploader's items
   * CLIENT-SIDE into the archive.org "Filters" rail (Media Type / Year / Subject / Collection /
   * Creator / Language). Absent keys are OMITTED (an item with no subjects carries no `subject`), so
   * a facet with zero values across the loaded set renders nothing. Only the profile fetch paths
   * (advancedsearch `uploader:<id>` + the authed `/services/my-items`) request + emit these; other
   * search surfaces leave them undefined. {@link facetFieldsFromMetadata} derives them.
   */
  subject?: string[];
  creator?: string[];
  collection?: string[];
  language?: string[];
  /** Single derived publication/added YEAR (the `year` facet): the first 4-digit year of the `year`
   *  metadata if present, else of `date`, else of `publicdate`. Undefined when none parses. */
  year?: number;
  /**
   * Short PLAIN-TEXT summary of the item's first `description` value (tags removed, whitespace
   * collapsed, cut to about 300 characters — see `descriptionSummary`). Never markup. Only on
   * `search` docs, and only when the query set {@link SearchQuery.withDescription}; omitted when
   * the item has no description.
   */
  description?: string;
}

/** The subset of {@link SearchDoc} carrying the client-side facet dimensions (see below). */
export type FacetFields = Pick<SearchDoc, 'subject' | 'creator' | 'collection' | 'language' | 'year'>;

/** The multivalued metadata keys projected as facet arrays (verbatim, authored order). */
const FACET_ARRAY_KEYS = ['subject', 'creator', 'collection', 'language'] as const;
/** Metadata keys consulted (in order) to derive the single `year` facet value. */
const YEAR_SOURCE_KEYS = ['year', 'date', 'publicdate'] as const;

/** First plausible 4-digit year (1000–9999) in a metadata string like `1895`, `1972-12-07`, or
 *  `2026-11-12 00:00:00`. Undefined when the string carries no 4-digit run. */
function parseYear(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const m = /\d{4}/.exec(value);
  if (!m) return undefined;
  const y = Number(m[0]);
  return y >= 1000 && y <= 9999 ? y : undefined;
}

/**
 * Derive the OPTIONAL facet fields from an item's metadata map (CONTRACT §6.1: metadata is
 * multivalued). Each array key keeps only its non-empty authored values (trimmed); an absent/empty
 * key is OMITTED entirely so the client can hide empty facets honestly. `year` is the first parseable
 * 4-digit year of `year`/`date`/`publicdate` (in that order). Shared by the in-memory and Prisma
 * repos so both profile fetch paths project identical facet data.
 */
export function facetFieldsFromMetadata(metadata: MetadataMap): FacetFields {
  const out: FacetFields = {};
  for (const key of FACET_ARRAY_KEYS) {
    const raw = metadata[key] ?? [];
    const values = key === 'subject' ? subjectParts(raw) : raw.map((v) => v.trim()).filter(Boolean);
    if (values.length > 0) out[key] = values;
  }
  for (const key of YEAR_SOURCE_KEYS) {
    const year = parseYear(metadata[key]?.[0]);
    if (year !== undefined) {
      out.year = year;
      break;
    }
  }
  return out;
}

export interface SearchResult {
  /** Total matches (authz-filtered), independent of `rows` — IA's `response.numFound`. */
  numFound: number;
  docs: SearchDoc[];
}

/**
 * Result of a keyset-paginated scrape (`GET|POST /services/search/v1/scrape`, the default
 * `ia search` backend). Mirrors IA's scrape body: `items` is this page (≤ `count` docs),
 * `total` is the FULL authz-filtered match count (IA's `total`, like `numFound` — independent
 * of the page), and `nextCursor` is the opaque token for the NEXT page. `nextCursor` is set IFF
 * more rows remain AFTER this page and is ABSENT on the last page — the client pages by resending
 * the cursor until the key disappears (internetarchive `search.py:_scrape`), so omitting it (not
 * sending null) is what terminates the client's loop.
 */
export interface ScrapeResult {
  items: SearchDoc[];
  total: number;
  nextCursor?: string;
}

/**
 * Thrown by `scrape` when the opaque `cursor` cannot be decoded (bad base64url, wrong version
 * prefix, or empty keyset). The scrape route maps it to a 400 IA error object — NEVER a crash and
 * NEVER a silent fall-through to page 1, which would let a tampered cursor page past the authz
 * filter. Keeping cursor decode in the repo (the sole place that both encodes and decodes the
 * token) guarantees the in-memory and Prisma repos mint byte-identical cursors.
 */
export class BadCursorError extends Error {
  constructor(message = 'malformed cursor') {
    super(message);
    this.name = 'BadCursorError';
  }
}

/**
 * Opaque scrape cursor codec. The scrape total order is `identifier ASC` (the unique item PK — a
 * naturally STABLE total order: consistent under concurrent writes, no deep-offset scan), so the
 * cursor is just the last identifier of the delivered page, base64url-encoded behind a version
 * prefix. The prefix lets `decodeScrapeCursor` reject a random/tampered token (which would not
 * decode to `v1:<id>`) as a 400 rather than resuming from an attacker-chosen point. Shared by BOTH
 * repos so their tokens are interchangeable (a cursor minted by one decodes in the other) — the
 * invariant the parity test leans on. Identifiers are constrained to ASCII `[A-Za-z0-9._-]`
 * (CONTRACT §6.1), where JS code-unit order (`<`/`>`) equals Postgres `COLLATE "C"` byte order, so
 * the keyset comparison is identical across repos.
 */
const SCRAPE_CURSOR_PREFIX = 'v1:';

// The decoded cursor payload must be a REAL item identifier. We validate against the very same
// `IdentifierSchema` the upload route enforces (packages/core, 3–100 chars of ASCII `[A-Za-z0-9._-]`
// with an optional leading `@` for user items), reused rather than re-expressed so the two can never
// drift (a hand-rolled superset once rejected valid `@_alice`/`@.ab` ids and would 400 a legitimately
// minted cursor mid-pagination). A forged payload carrying a NUL (`v1:\0`), a control char, a
// non-ASCII rune, or an overlong string fails this grammar and is a clean 400 — never a Postgres-bound
// 500, and never a cross-repo divergence. ASCII-only also preserves the `COLLATE "C"` == JS code-unit
// keyset invariant.
// Cap the raw token length before decoding so an all-base64url-charset blob can't force a huge
// allocation; a real token (prefix + ≤100-char id, base64url) is well under this.
const SCRAPE_CURSOR_MAX_LEN = 512;

export function encodeScrapeCursor(lastIdentifier: string): string {
  return Buffer.from(`${SCRAPE_CURSOR_PREFIX}${lastIdentifier}`, 'utf8').toString('base64url');
}

export function decodeScrapeCursor(cursor: string): string {
  // Reject anything that is not pure base64url BEFORE decoding — `Buffer.from(_, 'base64url')` is
  // lenient (it silently drops invalid characters), so a junk token would otherwise decode to
  // arbitrary bytes instead of failing. A strict charset check makes a malformed cursor a clean 400.
  if (cursor === '' || cursor.length > SCRAPE_CURSOR_MAX_LEN || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new BadCursorError();
  }
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!decoded.startsWith(SCRAPE_CURSOR_PREFIX)) throw new BadCursorError();
  const id = decoded.slice(SCRAPE_CURSOR_PREFIX.length);
  // Validate the decoded identifier itself (NOT just non-empty): a payload outside the real id
  // grammar — a NUL (`v1:\0` → base64url `djE6AA`), a control/unicode char, or an overlong string —
  // is a forged token, so 400, never a Postgres-bound 500 or a cross-repo divergence.
  if (!IdentifierSchema.safeParse(id).success) throw new BadCursorError();
  return id;
}

/** Options for a scrape page: `count` is the max docs in this page (the route enforces IA's
 *  min=100/max=10000 RangeException BEFORE calling); `cursor` is the opaque token from the previous
 *  page, absent on the first request. */
export interface ScrapeOptions {
  count: number;
  cursor?: string;
}

/**
 * One item in the AUTHED "my items" listing (`GET /services/my-items`, `listOwnedItems`). The
 * owner-only complement to the public search `SearchDoc`: it carries the extra fields the owner's
 * own profile grid needs to tell their uploads apart — the `visibility` column and whether the item
 * is moderation-`darkened` — which public search never surfaces (it only ever returns public+active
 * items). Everything here is the caller's OWN item, so revealing its visibility/darken state leaks
 * nothing (they already own it).
 */
export interface OwnedItemDoc extends SearchDoc {
  /** The item's visibility column (`public` | `unlisted` | `private`). */
  visibility: Visibility;
  /** The item's lifecycle state (`draft` | `active` | `darked`) — surfaced so the owner sees a
   *  not-yet-published draft in their own grid. */
  state: StoredItem['state'];
  /** True when the item is moderation-DARKENED (`darkenedAt` set, D27 — every public read returns
   *  451). Shown to the owner as a badge; the item is still theirs and still listed here. */
  darkened: boolean;
}

/** The fields the search rail can show value counts for (besides media type). */
export const VALUE_FACET_KEYS = ['year', 'subject', 'collection', 'creator', 'language'] as const;
export type ValueFacetKey = (typeof VALUE_FACET_KEYS)[number];
/** One value of a field and how many matching items carry it. */
export interface ValueFacet {
  value: string;
  count: number;
}
export type ValueFacets = Partial<Record<ValueFacetKey, ValueFacet[]>>;
/** Most values returned per field. */
export const MAX_FACET_VALUES = 50;

/** One row of the mediatype facet: a mediatype and how many matches it has for the query. */
export interface MediatypeFacet {
  mediatype: string;
  count: number;
}

/**
 * Structural aggregate for a collection's "About" tab (`GET /services/collection-stats/{id}`),
 * computed RECURSIVELY over the whole sub-collection subtree rooted at the id. Membership is
 * metadata, not a table (items whose multivalued `collection` metadata names the parent, CONTRACT
 * §6.1); sub-collections (members that are themselves `mediatype='collection'`) are walked too, so a
 * parent collection reports its sub-collections' content. Only public+active items at every level
 * count, content items (non-collection) are the aggregated members, and an item reachable via
 * multiple paths is counted once. NOT gated by the stats toggles. An unknown/empty/non-collection
 * id yields all zeros.
 */
export interface CollectionStats {
  /** Number of distinct content (non-collection) member items across the subtree. */
  item_count: number;
  /** Total complete files (current revision in state `complete`) across those content items. */
  file_count: number;
  /**
   * Sum of member `item.itemSize` in bytes, as a decimal STRING (CONTRACT §1: byte sizes are JSON
   * strings — they can exceed 2^53, and serializing via Number would silently lose precision). Held
   * as a bigint inside the repos and stringified at the edge, matching the per-file `size` wire shape.
   */
  storage_size: string;
}

// --- Derive tasks (CONTRACT §6/§8, D24) ------------------------------------

/**
 * A derive catalog row (`items.derive_task`) — the durable, authoritative record of ONE derivation
 * of ONE item, mirroring IA's catalog tasks. The BullMQ "derive" queue is only the wake-up/retry
 * transport; this row is the source of truth for status + the worker LEASE (fencing token +
 * expiry) so two workers can never double-publish against the same task. `inputRevision` pins the
 * ORIGINAL revision the task runs against (D24: a task must not publish against a replaced input).
 */
export interface StoredDeriveTask {
  id: string;
  /** Monotonic external task id (`derive_task.taskId`, autoincrement bigint). */
  taskId: bigint;
  itemId: string;
  /** The deriver command string (free-form, e.g. `derive:thumbnail`). */
  cmd: string;
  /** Deriver module name (`thumbnail` | `fulltext` | …). */
  module: string;
  /** Deriver module version, recorded for reproducibility. */
  moduleVersion: string;
  /** The ORIGINAL FileRevision id this task derives from (null if not pinned). */
  inputRevision: string | null;
  status: DeriveStatus;
  attempts: number;
  priority: number;
  resourceClass: string;
  /** The current holder's fencing token (null when unclaimed). Monotonic; a stale holder loses. */
  fencingToken: bigint | null;
  /** Lease expiry — after this a crashed holder's task may be re-claimed. Null when unclaimed. */
  leaseExpires: Date | null;
  submittime: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  error: string | null;
}

/** Create a queued derive task for an item (the worker records one per applicable deriver). */
export interface CreateDeriveTaskInput {
  /** The target item's identifier (resolved to `itemId` by the repo). */
  identifier: string;
  cmd: string;
  module: string;
  moduleVersion: string;
  /** The ORIGINAL FileRevision id this task derives from (D24 input pin). */
  inputRevision?: string;
  priority?: number;
  resourceClass?: string;
}

/** Options for an atomic claim/lease of a derive task. */
export interface ClaimDeriveTaskOptions {
  /** The fencing token to stamp on the row (monotonic; the worker mints it, e.g. `BigInt(Date.now())`). */
  fencingToken: bigint;
  /** Lease duration in ms; `leaseExpires` is set to `now + leaseMs`. */
  leaseMs: number;
  /** Clock override for tests (ms since epoch). Defaults to `Date.now()`. */
  now?: number;
}

export interface ItemRepository {
  getItem(identifier: string, opts?: ItemLoadOptions): Promise<StoredItem | null>;
  /** Authz-filtered search for anonymous callers (public + active only). */
  search(query: SearchQuery): Promise<SearchResult>;
  /**
   * Keyset-paginated scrape backing `GET|POST /services/search/v1/scrape` (the default `ia search`
   * backend). Applies the EXACT SAME authz + query filter as {@link search} — public+active only,
   * darkened excluded, plus mediatype/collection/uploader/text — so scrape is NOT a looser query
   * path and can never enumerate or page past the non-public items search already hides. Orders by
   * `identifier ASC` (a stable total order) and pages with the opaque keyset cursor
   * ({@link encodeScrapeCursor}/{@link decodeScrapeCursor}); `total` is the full authz-filtered
   * match count, independent of the page. A malformed `opts.cursor` throws {@link BadCursorError}.
   * `query.rows`/`query.sort` are ignored here (paging is by `opts.count` and the identifier keyset).
   */
  scrape(query: SearchQuery, opts: ScrapeOptions): Promise<ScrapeResult>;
  /**
   * The scrape `total` ONLY — the full authz-filtered match count for `total_only=true` requests —
   * WITHOUT fetching or projecting a page of items. Same authz + query filter as {@link scrape}, so
   * the number is identical to that request's `total`; it just skips the page query (and the cursor
   * entirely, since the total is cursor-independent). A perf path: a client asking only for the count
   * must not pay for a keyset page it will discard.
   */
  scrapeCount(query: SearchQuery): Promise<number>;
  /**
   * Per-mediatype match counts for the search facet rail. Applies the SAME authz + text + collection
   * + uploader filters as `search`, but IGNORES the `mediatype` clause and `sort`/`rows`, so the rail
   * can show every type's count (letting the user switch type) for the current query scope.
   */
  searchFacets(query: SearchQuery): Promise<MediatypeFacet[]>;
  /**
   * For each requested field, its most common values among the items the query matches — the
   * WHOLE query, media type included (the same match set as `search`). An item counts once per
   * distinct value; values are trimmed; `year` is the derived year. Biggest first, then by value;
   * at most `limit` per field.
   */
  searchValueFacets(query: SearchQuery, keys: ValueFacetKey[], limit: number): Promise<ValueFacets>;
  /**
   * The items OWNED by `userId` (`item.createdById === userId`) across ALL visibilities
   * (public/unlisted/private) and states (draft/active/darked), INCLUDING moderation-darkened ones,
   * newest-first. The authed complement to `search` (public-only, D16′): it backs the owner's own
   * profile grid so they can see and manage their non-public uploads, which never appear in public
   * search. Scoped STRICTLY to the single owner by the verified-keypair `userId` — it never accepts
   * a client-supplied id and never returns another user's items. An empty `userId` returns `[]`
   * (no owner to match; `createdById` is only ever stamped from a real user id).
   */
  listOwnedItems(userId: string): Promise<OwnedItemDoc[]>;
  /**
   * Ensure an item exists. Returns null when the item is absent and `createIfAbsent`
   * is false (caller maps to NoSuchBucket). Merges provided metadata into an existing
   * or freshly created item.
   */
  ensureItem(input: EnsureItemInput): Promise<StoredItem | null>;
  /** Seal a new file revision and flip the current pointer. Item must already exist. Charges the
   *  owner's storage quota atomically when `input.quota` is set (throws {@link QuotaExceededError}
   *  if the actual sealed size would exceed the cap). */
  putFileRevision(input: PutRevisionInput): Promise<StoredRevision>;
  /**
   * Fill in what a file's CURRENT revision is missing: its `mtime` and/or its `fileMeta`, each only
   * where the revision has none (a value already there is never replaced). Nothing else changes: no
   * new revision, no bytes, no quota. Returns true when something was written. A re-import uses it
   * to repair a file imported before these were kept.
   */
  fillRevisionDetails(input: FillRevisionDetailsInput): Promise<boolean>;
  /** Change files' own metadata, all or nothing (see PatchFileMetaInput). Null when done; else the
   *  name of a file that is not there, and nothing is written. Throws ItemDarkenedError /
   *  ItemNotOwnedError as the other writes do. */
  patchFileMeta(input: PatchFileMetaInput): Promise<string | null>;
  /** Remove a logical file. Returns false if it did not exist. Reconciles the owner's committed
   *  storage so freed bytes are reflected in the quota cache. */
  deleteFile(identifier: string, filename: string, cascade: boolean, opts?: DeleteFileOptions): Promise<boolean>;
  /**
   * Stage a storage reservation for an in-flight upload (addendum §SESSION-04). Atomic under the
   * per-user quota row lock: admits iff `committed + reserved + charge ≤ cap`, and on admission
   * records the reservation so a concurrent reserve/commit sees it. Returns `ok:false` (nothing
   * reserved) when the upload would exceed the cap. With an unlimited cap it reserves nothing and
   * returns only the per-file stream ceiling.
   */
  reserveStorage(req: StorageReservationRequest): Promise<StorageReservation>;
  /** Release a previously-staged reservation (on seal failure / rejection), decrementing
   *  `reservedBytes` (clamped at 0). A no-op for a 0 charge or an absent quota row. */
  releaseStorageReservation(userId: string, charge: bigint): Promise<void>;
  /** The user's committed + reserved storage, for display (/account). Zero when no quota row. */
  getUserStorage(userId: string): Promise<UserStorageUsage>;
  /**
   * Whether ANY file revision references this blob content address (`file_revision.sha256`). Used
   * for REFERENCE-SAFE reclamation of an orphaned, uncommitted upload (slice f, review #4): the ias3
   * route deletes a just-sealed blob only when this returns false, so a deduped blob another revision
   * points at is never removed. Content-addressing makes a false result safe to act on — nothing maps
   * to the address, and a later identical upload simply re-seals it.
   */
  isBlobReferenced(sha256: string): Promise<boolean>;
  /**
   * Atomically increment `item.viewCount` by one and return the NEW count; null if the item is
   * absent. The caller (POST /services/view) has already done the Redis per-visitor/24h dedup and
   * the `config.stats.views` gate, so this is only reached on a genuine first-view-in-window.
   */
  incrementViewCount(identifier: string): Promise<number | null>;
  /**
   * Fire-and-forget download accounting (gated by `config.stats.downloads` in the route): increment
   * `item_file.downloadCount` + `item.downloadCount` and append a `download_event` row. Resolves
   * silently; a stats error must never break the byte serve, so the caller does not await the result
   * on the hot path.
   */
  recordDownload(identifier: string, filename: string): Promise<void>;
  /** Structural member aggregate for a collection's About tab (unknown/empty id ⇒ all zeros). */
  getCollectionStats(identifier: string): Promise<CollectionStats>;

  // --- Derive tasks (CONTRACT §6/§8, D24) ----------------------------------
  /**
   * Create a `queued` derive task for the item named by `input.identifier`. Throws if the item does
   * not exist (an item is always ensured before its files are sealed, so a derive always has one).
   */
  createDeriveTask(input: CreateDeriveTaskInput): Promise<StoredDeriveTask>;
  /**
   * Atomically CLAIM a specific queued task: flip `queued → running`, bump `attempts`, and stamp the
   * `fencingToken` + `leaseExpires` + `startedAt`. The flip is a compare-and-set on `status='queued'`
   * (a single-row conditional UPDATE), so of two racing workers exactly one claims it; the loser gets
   * `null`. BullMQ decides WHICH job a worker handles; this method's job is the durable lease/fencing
   * on the matching catalog row. Returns the claimed task, or `null` if it was not claimable (already
   * running/finished/absent).
   */
  claimDeriveTask(taskId: bigint, opts: ClaimDeriveTaskOptions): Promise<StoredDeriveTask | null>;
  /**
   * Mark a task `completed` (sets `finishedAt`). When `fencingToken` is given the write is guarded on
   * it (a stale holder whose lease was stolen cannot complete a task another worker now owns). A no-op
   * if nothing matches.
   */
  completeDeriveTask(taskId: bigint, opts?: { fencingToken?: bigint }): Promise<void>;
  /**
   * Mark a task `failed`, recording `error` (sets `finishedAt`). Same optional fencing-token guard as
   * {@link completeDeriveTask}. A no-op if nothing matches.
   */
  failDeriveTask(taskId: bigint, error: string, opts?: { fencingToken?: bigint }): Promise<void>;
}
