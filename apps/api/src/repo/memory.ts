import { randomUUID } from 'node:crypto';
import { descriptionSummary } from './plain-text.js';
import { cleanFileMeta, type FileMeta } from './fileMeta.js';
import {
  addedFileConflict,
  fitsStorageQuota,
  guessMediatype,
  foldersOfName,
  isUnlimited,
  storageChargeBytes,
  storageHeadroom,
  streamByteCap,
} from '@ia-foss/core';
import {
  decodeScrapeCursor,
  effectiveDownloads,
  encodeScrapeCursor,
  facetFieldsFromMetadata,
  subjectParts,
  trimField,
  type ValueFacetKey,
  type ValueFacets,
  AddedNameError,
  ItemDarkenedError,
  ItemNotOwnedError,
  ItemExistsError,
  QuotaExceededError,
  type ClaimDeriveTaskOptions,
  type CollectionStats,
  type CreateDeriveTaskInput,
  type EnsureItemInput,
  type FillRevisionDetailsInput,
  type ItemRepository,
  type MediatypeFacet,
  type OwnedItemDoc,
  type PutRevisionInput,
  type ScrapeOptions,
  type ScrapeResult,
  type SearchDoc,
  type SearchQuery,
  type SearchResult,
  type StorageReservation,
  type StorageReservationRequest,
  type StoredDeriveTask,
  type StoredFile,
  type StoredItem,
  type StoredRevision,
  type UserStorageUsage,
  type DeleteFileOptions,
  type AuditEntry,
  CollectionGoneError,
  type ItemLoadOptions,
  type PatchFileMetaInput,
} from './types.js';
import { editsOwnItem, staffDeleteRecord, staffEditRecord, staffFileMetaRecord, staffUploadRecord } from './staffEdit.js';

const MEDIATYPES = new Set([
  'texts',
  'movies',
  'audio',
  'image',
  'software',
  'data',
  'web',
  'collection',
]);

/**
 * In-memory ItemRepository (CONTRACT §6). Backs the wire contract without Postgres this
 * milestone; a Prisma implementation slots behind the same interface later. Not durable
 * across process restarts — intentional (the DB is the later system of record, §8).
 */
export class InMemoryItemRepository implements ItemRepository {
  private readonly items = new Map<string, StoredItem>();
  /** Audit records a repo method wrote with its change (tests read them). */
  readonly audits: Array<AuditEntry & { target: string }> = [];
  /**
   * Tiny in-memory stand-in for `auth.user`, keyed by user id. The Prisma repo resolves the
   * uploader via the `createdBy` FK join; the test double resolves it from here so `/metadata`'s
   * `uploader` shape can be exercised without a live Postgres. Tests call `seedUser` then create an
   * item with that `createdById`.
   */
  private readonly users = new Map<string, { name: string; username: string | null }>();
  /** Outstanding staged storage reservations per user (addendum §SESSION-04). The in-memory double
   *  runs serially, so these just mirror the DB counter's accounting for the route-level tests. */
  private readonly reservedBytes = new Map<string, bigint>();
  /** Derive catalog rows, keyed by `taskId` (the in-memory analogue of `items.derive_task`). */
  private readonly deriveTasks = new Map<bigint, StoredDeriveTask>();
  /** Monotonic `taskId` sequence (the autoincrement column's stand-in). */
  private deriveTaskSeq = 0n;

  /** Register a user so an item created with this `createdById` resolves an `uploader` (test seam). */
  seedUser(id: string, info: { name: string; username: string | null }): void {
    this.users.set(id, info);
  }

  /**
   * Set/clear an item's moderation darken marker (`items.item.darkenedAt`, D27) — the test double for
   * the moderation uphold/revert the web `lib/moderation` performs via Prisma. A Date darkens the item
   * (every read path then returns 451, and it drops out of search); `null` reverts it. Per-item only:
   * it touches EXACTLY this identifier and never any other item sharing its payload/blob.
   */
  setDarkenedAt(identifier: string, darkenedAt: Date | null): boolean {
    const item = this.items.get(identifier);
    if (!item) return false;
    item.darkenedAt = darkenedAt;
    item.updatedAt = new Date();
    return true;
  }

  /** Committed logical storage attributed to a user = Σ over their items of Σ current complete
   *  revision sizes (CONTRACT §6.1). Computed on demand (no cache needed in the single-threaded
   *  double). */
  private committedStorageFor(userId: string): bigint {
    let total = 0n;
    for (const item of this.items.values()) {
      if (item.createdById !== userId) continue;
      for (const file of item.files.values()) {
        const rev = file.currentRevision;
        if (rev && rev.state === 'complete') total += rev.size;
      }
    }
    return total;
  }

  // Loads the whole item whatever `_opts` asks: more files than asked for is still correct.
  async getItem(identifier: string, _opts?: ItemLoadOptions): Promise<StoredItem | null> {
    const item = this.items.get(identifier);
    if (!item) return null;
    // Resolve the uploader display identity from the user registry at read time (parity with the
    // Prisma repo's `createdBy` join), so a user seeded after the item is still reflected.
    const uploader = item.createdById != null ? this.users.get(item.createdById) : undefined;
    if (uploader) item.createdBy = { name: uploader.name, username: uploader.username };
    else delete item.createdBy;
    return item;
  }

  /**
   * The ONE authz + query predicate shared by `search`, `searchFacets`, and `scrape`, so every
   * search surface filters IDENTICALLY (CONTRACT §6/§4, D16′) — scrape is deliberately NOT a looser
   * query path than advancedsearch. Authz first (anonymous sees public + active only; a
   * moderation-darkened item is excluded, treated like non-public, D27), then the mediatype clause
   * (skipped for the facet rail via `ignoreMediatype`), collection membership (every requested id),
   * the uploader clause, and the free-text contains `needle` (pre-lowercased by the caller).
   */
  private matchesSearch(
    item: StoredItem,
    query: SearchQuery,
    opts: { ignoreMediatype?: boolean; needle?: string } = {},
  ): boolean {
    if (item.visibility !== 'public' || item.state !== 'active' || item.darkenedAt != null) {
      return false;
    }
    if (!opts.ignoreMediatype && query.mediatype && item.mediatype !== query.mediatype) return false;
    // `collection:<id>` keeps only members: items whose multivalued `collection` metadata contains
    // EVERY requested id (repeated clauses AND; CONTRACT §6.1 — membership is metadata, not a table).
    if (
      query.collection &&
      !query.collection.every((c) => (item.metadata['collection'] ?? []).includes(c))
    ) {
      return false;
    }
    for (const f of query.fields ?? []) {
      const want = trimField(f.value).toLowerCase();
      const have = item.metadata[f.key] ?? [];
      // A topic is found on its own as well as in the value that carries it (see subjectParts).
      const candidates = f.key === 'subject' ? [...have.map(trimField), ...subjectParts(have)] : have.map(trimField);
      if (!candidates.some((v) => v.toLowerCase() === want)) return false;
    }
    if (query.year !== undefined && facetFieldsFromMetadata(item.metadata).year !== query.year) {
      return false;
    }
    // `uploader:<userId>` keeps only this user's uploads (createdById == userId) — the profile grid.
    if (query.uploader && item.createdById !== query.uploader) return false;
    if (opts.needle) {
      const title = item.metadata['title']?.[0] ?? item.identifier;
      if (!`${item.identifier} ${title}`.toLowerCase().includes(opts.needle)) return false;
    }
    return true;
  }

  /** The public SearchDoc projection shared by `search` + `scrape`: title (first authored `title`
   *  value, else identifier), engagement counts, and the effective-downloads value (REINSPECT-03). */
  private toSearchDoc(item: StoredItem): SearchDoc {
    return {
      identifier: item.identifier,
      title: item.metadata['title']?.[0] ?? item.identifier,
      mediatype: item.mediatype,
      views: item.viewCount,
      favorites: item.favoriteCount,
      // IA download counter via the shared `effectiveDownloads` policy (REINSPECT-03): FIRST authored
      // `downloads` metadata when digits-only, else the live column — the same value the sort uses.
      downloads: effectiveDownloads(item.metadata['downloads']?.[0], item.downloadCount),
      // Archived timestamp for the profile list/compact "Archived" column: IA `addeddate`/`publicdate`,
      // else the item's creation time.
      addeddate:
        item.metadata['addeddate']?.[0] ??
        item.metadata['publicdate']?.[0] ??
        item.createdAt.toISOString(),
      // Optional facet fields for the profile grid's client-side Filters rail (archive.org parity).
      ...facetFieldsFromMetadata(item.metadata),
    };
  }

  async search(query: SearchQuery): Promise<SearchResult> {
    // An invalid mediatype filter matches nothing (parity with the DB enum constraint).
    if (query.mediatype && !MEDIATYPES.has(query.mediatype)) return { numFound: 0, docs: [] };
    const needle = query.text?.toLowerCase();

    const matches: { doc: SearchDoc; createdAt: number }[] = [];
    for (const item of this.items.values()) {
      if (!this.matchesSearch(item, query, needle ? { needle } : {})) continue;
      const doc = this.toSearchDoc(item);
      if (query.withDescription) {
        const description = descriptionSummary(item.metadata['description']);
        if (description !== undefined) doc.description = description;
      }
      matches.push({ doc, createdAt: item.createdAt.getTime() });
    }

    // Sort BEFORE the rows limit so "top N" is global. Default: identifier asc. Every branch
    // tiebreaks on identifier for determinism.
    const sort = query.sort;
    matches.sort((a, b) => {
      let primary = 0;
      if (sort?.field === 'downloads') {
        primary = (b.doc.downloads ?? 0) - (a.doc.downloads ?? 0); // desc baseline
      } else if (sort?.field === 'addeddate') {
        primary = b.createdAt - a.createdAt; // desc baseline
      }
      if (sort?.dir === 'asc') primary = -primary;
      return primary !== 0 ? primary : a.doc.identifier.localeCompare(b.doc.identifier);
    });
    // Offset into the ordered set (IA `start`), then take `rows`; numFound stays the full count.
    const start = query.start ?? 0;
    return {
      numFound: matches.length,
      docs: matches.slice(start, start + query.rows).map((m) => m.doc),
    };
  }

  async scrape(query: SearchQuery, opts: ScrapeOptions): Promise<ScrapeResult> {
    // Decode the keyset cursor FIRST — a malformed token throws BadCursorError (→ 400 at the route),
    // never a silent fall-through to page 1, so a tampered cursor cannot page past the authz filter.
    const after = opts.cursor !== undefined ? decodeScrapeCursor(opts.cursor) : undefined;
    // An invalid mediatype filter matches nothing (parity with the DB enum constraint + `search`).
    if (query.mediatype && !MEDIATYPES.has(query.mediatype)) return { items: [], total: 0 };
    const needle = query.text?.toLowerCase();

    // Same authz + query predicate as `search` — scrape is NOT a looser path. Collect every match,
    // then order by identifier ASC (the stable total order the cursor keys on). Code-unit `<`/`>`
    // on the ASCII identifier charset equals Postgres `COLLATE "C"`, so this matches the Prisma repo.
    const all: SearchDoc[] = [];
    for (const item of this.items.values()) {
      if (!this.matchesSearch(item, query, needle ? { needle } : {})) continue;
      all.push(this.toSearchDoc(item));
    }
    all.sort((a, b) => (a.identifier < b.identifier ? -1 : a.identifier > b.identifier ? 1 : 0));

    // `total` is the FULL authz-filtered match count, independent of the page/cursor (IA's `total`).
    const total = all.length;
    // Keyset page: strictly the matches whose identifier sorts AFTER the cursor. Fetch one extra to
    // learn whether another page remains without a second scan: count+1 rows ⇒ there is a next page.
    const remaining = after !== undefined ? all.filter((d) => d.identifier > after) : all;
    const page = remaining.slice(0, opts.count + 1);
    if (page.length > opts.count) {
      const items = page.slice(0, opts.count);
      return { items, total, nextCursor: encodeScrapeCursor(items[items.length - 1]!.identifier) };
    }
    return { items: page, total };
  }

  async scrapeCount(query: SearchQuery): Promise<number> {
    // The `total_only=true` count: the SAME authz + query predicate as `scrape`, but we only count —
    // no SearchDoc projection, no sort, no page slice, no cursor. Byte-identical match set to the
    // `total` a full `scrape` of the same query would report.
    if (query.mediatype && !MEDIATYPES.has(query.mediatype)) return 0;
    const needle = query.text?.toLowerCase();
    let total = 0;
    for (const item of this.items.values()) {
      if (this.matchesSearch(item, query, needle ? { needle } : {})) total += 1;
    }
    return total;
  }

  async listOwnedItems(userId: string): Promise<OwnedItemDoc[]> {
    // No authz/visibility filter (unlike `search`): this returns the OWNER'S items across every
    // visibility and state, darkened included. Scoped strictly to the one owner — an empty id (no
    // real owner) matches nothing, mirroring the route's non-empty-userId guard.
    if (!userId) return [];
    const matches: { doc: OwnedItemDoc; createdAt: number }[] = [];
    for (const item of this.items.values()) {
      if (item.createdById !== userId) continue;
      const title = item.metadata['title']?.[0] ?? item.identifier;
      matches.push({
        doc: {
          identifier: item.identifier,
          title,
          mediatype: item.mediatype,
          views: item.viewCount,
          favorites: item.favoriteCount,
          downloads: effectiveDownloads(item.metadata['downloads']?.[0], item.downloadCount),
          // Archived timestamp for the owner grid's list/compact "Archived" column (same rule as the
          // public search doc).
          addeddate:
            item.metadata['addeddate']?.[0] ??
            item.metadata['publicdate']?.[0] ??
            item.createdAt.toISOString(),
          visibility: item.visibility,
          state: item.state,
          darkened: item.darkenedAt != null,
          // Same facet projection as the public search doc, so the owner's grid facets identically.
          ...facetFieldsFromMetadata(item.metadata),
        },
        createdAt: item.createdAt.getTime(),
      });
    }
    // Newest-first (addeddate desc), identifier tiebreak for determinism — matches the profile grid's
    // expected order (the web renders "Date archived" as this fetch order).
    matches.sort(
      (a, b) => b.createdAt - a.createdAt || a.doc.identifier.localeCompare(b.doc.identifier),
    );
    return matches.map((m) => m.doc);
  }

  async searchValueFacets(
    query: SearchQuery,
    keys: ValueFacetKey[],
    limit: number,
  ): Promise<ValueFacets> {
    const needle = query.text?.toLowerCase();
    const counts = new Map<ValueFacetKey, Map<string, number>>(keys.map((k) => [k, new Map()]));
    for (const item of this.items.values()) {
      if (!this.matchesSearch(item, query, needle ? { needle } : {})) continue;
      for (const key of keys) {
        const values =
          key === 'year'
            ? [facetFieldsFromMetadata(item.metadata).year].filter((y) => y !== undefined).map(String)
            : key === 'subject'
              ? subjectParts(item.metadata[key] ?? [])
              : (item.metadata[key] ?? [])
                .filter((v) => trimField(v) !== '')
                // A collection id is matched exactly, so it is counted exactly as stored.
                .map((v) => (key === 'collection' ? v : trimField(v)));
        const bucket = counts.get(key)!;
        for (const v of new Set(values)) bucket.set(v, (bucket.get(v) ?? 0) + 1);
      }
    }
    const out: ValueFacets = {};
    for (const key of keys) {
      out[key] = [...counts.get(key)!.entries()]
        .map(([value, count]) => ({ value, count }))
        .sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0))
        .slice(0, limit);
    }
    return out;
  }

  async searchFacets(query: SearchQuery): Promise<MediatypeFacet[]> {
    const needle = query.text?.toLowerCase();
    const counts = new Map<string, number>();
    for (const item of this.items.values()) {
      // Same authz + text/collection/uploader predicates as `search`, but NOT the mediatype clause
      // (`ignoreMediatype`), so the rail can show every type's count. Darkened items excluded (D27).
      if (!this.matchesSearch(item, query, { ignoreMediatype: true, ...(needle ? { needle } : {}) })) {
        continue;
      }
      counts.set(item.mediatype, (counts.get(item.mediatype) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([mediatype, count]) => ({ mediatype, count }))
      .sort((a, b) => b.count - a.count || a.mediatype.localeCompare(b.mediatype));
  }

  async ensureItem(input: EnsureItemInput): Promise<StoredItem | null> {
    let staffRecord: AuditEntry | undefined;
    let item = this.items.get(input.identifier);
    // Collections this write adds must exist (parity with the Prisma repo, create path included).
    if (input.collectionsMustExist && input.metadata?.['collection']) {
      const had = new Set(item?.metadata['collection'] ?? []);
      const gone = input.metadata['collection'].filter((c) => !had.has(c) && this.items.get(c)?.mediatype !== 'collection');
      if (gone.length > 0) throw new CollectionGoneError(gone);
    }
    if (!item) {
      if (!input.createIfAbsent) return null;
      const now = new Date();
      item = {
        identifier: input.identifier,
        mediatype: input.mediatype ?? 'data',
        // Nobody chose one: worked out from the files as they come (parity with the Prisma repo).
        ...(input.mediatype == null && !input.metadata?.['mediatype']?.[0] ? { mediatypeGuessed: true } : {}),
        state: 'active',
        visibility: input.visibility ?? 'public',
        // Owner stamped at creation only (addendum §SESSION-01); never overwritten on merge.
        ...(input.createdById != null ? { createdById: input.createdById } : {}),
        // Items are created LIVE; a moderator darkens later (setDarkenedAt / web moderation).
        darkenedAt: null,
        // Engagement counters start at 0; only the stats-gated paths ever raise them.
        viewCount: 0,
        favoriteCount: 0,
        downloadCount: 0,
        metadata: {},
        files: new Map<string, StoredFile>(),
        createdAt: now,
        updatedAt: now,
      };
      this.items.set(input.identifier, item);
    } else {
      // EXISTING item. WRITE FREEZE (#6): refuse ANY mutation of a darkened item (parity with the
      // Prisma repo, where this is enforced under the item-row lock). ItemDarkenedError → 451.
      if (input.onlyIfAbsent) throw new ItemExistsError();
      if (input.onlyIfOwnedBy != null && item.createdById !== input.onlyIfOwnedBy) throw new ItemNotOwnedError();
      if (item.darkenedAt != null) throw new ItemDarkenedError();
      if (input.editor && !editsOwnItem(item, input.editor)) {
        staffRecord = staffEditRecord(item, input.metadata ?? {}, input.editor, input.visibility);
      }
      if (input.visibility != null) {
        // Authenticated visibility UPDATE on an EXISTING item (addendum §SESSION-03): write the
        // `visibility` COLUMN directly, never a metadata row. The route authorized this change
        // (owner/admin) before calling. A merge-only PUT carries no `visibility` and leaves the
        // current visibility untouched.
        item.visibility = input.visibility;
        item.updatedAt = new Date();
      }
    }
    if (input.metadata) {
      // Replace provided keys (authored value order preserved by the caller's MetadataMap). A key
      // provided with an EMPTY value list removes it outright — this is how the metadata-write
      // path expresses a whole-key `remove` through the merge-only surface (CONTRACT §6.3). Parity
      // with the Prisma repo, which deletes the key's rows and creates none.
      for (const [k, v] of Object.entries(input.metadata)) {
        if (v.length === 0) delete item.metadata[k];
        else item.metadata[k] = [...v];
      }
      if (input.metadata['mediatype']?.[0]) {
        item.mediatype = input.metadata['mediatype'][0] as StoredItem['mediatype'];
        delete item.mediatypeGuessed;
      }
      item.updatedAt = new Date();
    }
    if (staffRecord) this.audits.push({ ...staffRecord, target: input.identifier });
    return item;
  }

  async putFileRevision(input: PutRevisionInput): Promise<StoredRevision> {
    const item = this.items.get(input.identifier);
    if (!item) throw new Error(`item not found: ${input.identifier}`);
    // WRITE FREEZE (#6): no file seal on a darkened item (parity with the Prisma repo's locked check).
    if (item.darkenedAt != null) throw new ItemDarkenedError();
    // Added from the file editor: the name is checked again as the item is now (parity with Prisma).
    if (input.checkAdded) {
      const onPath = foldersOfName(input.filename).find((f) => item.files.has(f)) ?? null;
      const problem = addedFileConflict(input.filename, {
        derived: item.files.get(input.filename)?.currentRevision?.source === 'derivative',
        isFolder: [...item.files.keys()].some((n) => n.startsWith(`${input.filename}/`)),
        fileOnPath: onPath,
      });
      if (problem) throw new AddedNameError(problem);
    }

    let file = item.files.get(input.filename);

    // Commit-time authoritative quota check on the ACTUAL sealed size (addendum §SESSION-04),
    // mirroring the Prisma repo: charge the growth over the current revision, exclude this upload's
    // own reservation, and reject (throw) if it would exceed the cap — BEFORE the revision is
    // recorded, so a rejected upload leaves no revision and the caller releases the reservation.
    if (input.quota) {
      const currentSize =
        file?.currentRevision && file.currentRevision.state === 'complete'
          ? file.currentRevision.size
          : 0n;
      const charge = storageChargeBytes(currentSize, input.size);
      const reserved = this.reservedBytes.get(input.quota.userId) ?? 0n;
      const otherReserved = reserved - input.quota.reservedCharge;
      if (
        !fitsStorageQuota({
          cap: input.quota.cap,
          committedBytes: this.committedStorageFor(input.quota.userId),
          reservedBytes: otherReserved > 0n ? otherReserved : 0n,
          charge,
        })
      ) {
        throw new QuotaExceededError();
      }
    }

    if (!file) {
      file = { filename: input.filename, revisions: [], downloadCount: 0 };
      item.files.set(input.filename, file);
    }

    const nextRevision = file.revisions.reduce((max, r) => Math.max(max, r.revision), 0) + 1;
    const revisionId = randomUUID();
    const revision: StoredRevision = {
      id: revisionId,
      revision: nextRevision,
      source: input.source ?? 'original',
      sha256: input.sha256,
      md5: input.md5,
      sha1: input.sha1,
      size: input.size,
      format: input.format,
      mtime: input.mtime,
      fileMeta: cleanFileMeta(input.fileMeta),
      // Derive lineage (D24): a derivative records its parent original's revision id. Mirrors the
      // Prisma repo threading `file_revision.derivedFromId`.
      derivedFromId: input.derivedFromId,
      state: 'complete', // seal + verify happened before this call (CONTRACT §8.4)
      createdAt: new Date(),
    };
    file.revisions.push(revision);
    file.currentRevision = revision; // atomic current-pointer flip
    item.updatedAt = new Date();
    reguessMediatype(item);
    // Consume this upload's staged reservation (committed storage is recomputed on demand).
    if (input.quota) this.consumeReservation(input.quota.userId, input.quota.reservedCharge);
    // Staff adding to someone else's item: recorded with the revision (parity with the Prisma repo).
    if (input.editor && !editsOwnItem(item, input.editor)) {
      this.audits.push({ ...staffUploadRecord(input.filename, nextRevision, revisionId, input.editor), target: input.identifier });
    }
    return revision;
  }

  async fillRevisionDetails(input: FillRevisionDetailsInput): Promise<boolean> {
    const item = this.items.get(input.identifier);
    // WRITE FREEZE (#6): nothing about a darkened item changes (parity with the Prisma repo).
    if (item?.darkenedAt != null) throw new ItemDarkenedError();
    const rev = item?.files.get(input.filename)?.currentRevision;
    if (!rev) return false;
    let changed = false;
    if (rev.mtime === undefined && input.mtime !== undefined) {
      rev.mtime = input.mtime;
      changed = true;
    }
    const fileMeta = cleanFileMeta(input.fileMeta);
    if (rev.fileMeta === undefined && fileMeta !== undefined) {
      rev.fileMeta = fileMeta;
      changed = true;
    }
    return changed;
  }

  async patchFileMeta(input: PatchFileMetaInput): Promise<string | null> {
    const item = this.items.get(input.identifier);
    if (!item) return input.changes[0]?.filename ?? null;
    if (input.onlyIfOwnedBy !== undefined && (item.createdById ?? null) !== (input.onlyIfOwnedBy ?? null)) {
      throw new ItemNotOwnedError();
    }
    if (item.darkenedAt != null) throw new ItemDarkenedError();
    // Work on copies; write only when every change has gone through (parity with the transaction).
    const next = new Map<string, FileMeta | undefined>();
    for (const { filename, apply } of input.changes) {
      const rev = item.files.get(filename)?.currentRevision;
      if (!rev) return filename;
      const before = next.has(filename) ? next.get(filename) : cleanFileMeta(rev.fileMeta);
      next.set(filename, cleanFileMeta(apply(before ? { ...before } : undefined)));
    }
    for (const [filename, fileMeta] of next) {
      const rev = item.files.get(filename)!.currentRevision!;
      if (fileMeta) rev.fileMeta = fileMeta;
      else delete rev.fileMeta;
    }
    if (input.editor && !editsOwnItem(item, input.editor)) {
      this.audits.push({ ...staffFileMetaRecord([...next.keys()], input.editor), target: input.identifier });
    }
    return null;
  }

  async deleteFile(identifier: string, filename: string, _cascade: boolean, opts: DeleteFileOptions = {}): Promise<boolean> {
    const item = this.items.get(identifier);
    if (!item) return false;
    if (opts.onlyIfOwnedBy !== undefined && (item.createdById ?? null) !== (opts.onlyIfOwnedBy ?? null)) {
      throw new ItemNotOwnedError();
    }
    // WRITE FREEZE (#6): no delete on a darkened item (parity with the Prisma repo's locked check).
    if (item.darkenedAt != null) throw new ItemDarkenedError();
    const existed = item.files.delete(filename);
    if (existed && opts.editor && !editsOwnItem(item, opts.editor)) {
      this.audits.push({ ...staffDeleteRecord(filename, opts.editor), target: identifier });
    }
    if (existed) {
      item.updatedAt = new Date();
      reguessMediatype(item);
    }
    return existed;
  }

  async reserveStorage(req: StorageReservationRequest): Promise<StorageReservation> {
    if (isUnlimited(req.cap)) {
      return { ok: true, charge: 0n, streamCap: streamByteCap(req.maxUploadBytes, null) };
    }
    const committed = this.committedStorageFor(req.userId);
    const reserved = this.reservedBytes.get(req.userId) ?? 0n;
    let charge: bigint;
    let maxByStorage: bigint;
    if (req.declaredSize !== null) {
      charge = storageChargeBytes(req.currentRevisionSize, req.declaredSize);
      if (!fitsStorageQuota({ cap: req.cap, committedBytes: committed, reservedBytes: reserved, charge })) {
        return { ok: false, charge: 0n, streamCap: null };
      }
      maxByStorage = req.currentRevisionSize + charge;
    } else {
      const head = storageHeadroom(req.cap, committed, reserved) ?? 0n;
      if (head === 0n && req.currentRevisionSize === 0n) {
        return { ok: false, charge: 0n, streamCap: null };
      }
      charge = head;
      maxByStorage = req.currentRevisionSize + head;
    }
    if (charge > 0n) this.reservedBytes.set(req.userId, reserved + charge);
    return { ok: true, charge, streamCap: streamByteCap(req.maxUploadBytes, maxByStorage) };
  }

  async releaseStorageReservation(userId: string, charge: bigint): Promise<void> {
    this.consumeReservation(userId, charge);
  }

  private consumeReservation(userId: string, charge: bigint): void {
    if (charge <= 0n) return;
    const next = (this.reservedBytes.get(userId) ?? 0n) - charge;
    if (next > 0n) this.reservedBytes.set(userId, next);
    else this.reservedBytes.delete(userId);
  }

  async getUserStorage(userId: string): Promise<UserStorageUsage> {
    return {
      committedBytes: this.committedStorageFor(userId),
      reservedBytes: this.reservedBytes.get(userId) ?? 0n,
    };
  }

  async isBlobReferenced(sha256: string): Promise<boolean> {
    // Any revision (current or historical) of any file keeps the blob live (review #4).
    for (const item of this.items.values()) {
      for (const file of item.files.values()) {
        if (file.revisions.some((r) => r.sha256 === sha256)) return true;
      }
    }
    return false;
  }

  async incrementViewCount(identifier: string): Promise<number | null> {
    const item = this.items.get(identifier);
    if (!item) return null;
    item.viewCount += 1;
    return item.viewCount;
  }

  async recordDownload(identifier: string, filename: string): Promise<void> {
    const item = this.items.get(identifier);
    if (!item) return;
    item.downloadCount += 1;
    const file = item.files.get(filename);
    if (file) file.downloadCount += 1;
    // The DownloadEvent log is a DB-only concern (the fine-grained time series); the in-memory
    // double only maintains the denormalized counters it can serve.
  }

  async getCollectionStats(identifier: string): Promise<CollectionStats> {
    // Aggregate over the ENTIRE sub-collection subtree rooted at `identifier`, not just its direct
    // members (CONTRACT §6.1). Collections ARE items (mediatype='collection'); membership is a
    // multivalued `collection` metadata value naming the parent. A parent collection must report the
    // content of its sub-collections too. Mirrors the prisma WITH RECURSIVE semantics exactly.
    //
    // BFS over the collection graph: `visited` holds the collection identifiers already expanded and
    // is the cycle guard — collections can reference each other in cycles (a↔b), so a child is only
    // enqueued the first time it is seen, which terminates the walk in finite time. A member that is
    // itself a PUBLIC+ACTIVE collection is a sub-collection to recurse into; a member that is NOT a
    // collection is a CONTENT item, collected into `contentIds` (a Set ⇒ DISTINCT by identifier, so a
    // diamond item reachable via two sub-collections counts once). Only public+active items are
    // traversed/counted at EVERY level — a private sub-collection is never entered and private/darked
    // content is never summed.
    //
    // #5 ROOT GUARD: seed the traversal ONLY from an EXISTING, PUBLIC+ACTIVE, NON-DARKENED collection.
    // An absent / non-collection / private / draft / DARKENED root seeds nothing ⇒ all-zero aggregate
    // (identical to an unknown id), so a darkened collection never surfaces its (or its subtree's)
    // stats via the About tab. Mirrors the prisma anchor's existence+public+non-darkened guard.
    const root = this.items.get(identifier);
    if (
      !root ||
      root.mediatype !== 'collection' ||
      root.visibility !== 'public' ||
      root.state !== 'active' ||
      root.darkenedAt != null
    ) {
      return { item_count: 0, file_count: 0, storage_size: '0' };
    }
    const visited = new Set<string>([identifier]);
    const queue: string[] = [identifier];
    const contentIds = new Set<string>();
    while (queue.length > 0) {
      const parent = queue.shift()!;
      for (const item of this.items.values()) {
        // Authz at every level; a darkened item (moderation 451) is skipped too so the public About
        // tab never counts its bytes/files or traverses into it (D27).
        if (item.visibility !== 'public' || item.state !== 'active' || item.darkenedAt != null) continue;
        if (!(item.metadata['collection'] ?? []).includes(parent)) continue; // direct member of parent
        if (item.mediatype === 'collection') {
          if (!visited.has(item.identifier)) {
            visited.add(item.identifier);
            queue.push(item.identifier);
          }
        } else {
          contentIds.add(item.identifier);
        }
      }
    }
    let fileCount = 0;
    // Accumulate bytes as a bigint so a large collection never loses precision past 2^53; the wire
    // value is the decimal string (CONTRACT §1, STATS-07).
    let storageSize = 0n;
    for (const id of contentIds) {
      const item = this.items.get(id);
      if (!item) continue;
      for (const file of item.files.values()) {
        const rev = file.currentRevision;
        if (rev && rev.state === 'complete') {
          fileCount += 1;
          storageSize += rev.size;
        }
      }
    }
    return { item_count: contentIds.size, file_count: fileCount, storage_size: storageSize.toString() };
  }

  // --- Derive tasks (CONTRACT §6/§8, D24) ----------------------------------

  async createDeriveTask(input: CreateDeriveTaskInput): Promise<StoredDeriveTask> {
    const item = this.items.get(input.identifier);
    if (!item) throw new Error(`item not found: ${input.identifier}`);
    const taskId = ++this.deriveTaskSeq;
    const task: StoredDeriveTask = {
      id: randomUUID(),
      taskId,
      itemId: item.identifier, // the in-memory repo keys items by identifier (its "id")
      cmd: input.cmd,
      module: input.module,
      moduleVersion: input.moduleVersion,
      inputRevision: input.inputRevision ?? null,
      status: 'queued',
      attempts: 0,
      priority: input.priority ?? 0,
      resourceClass: input.resourceClass ?? 'cpu',
      fencingToken: null,
      leaseExpires: null,
      submittime: new Date(),
      startedAt: null,
      finishedAt: null,
      error: null,
    };
    this.deriveTasks.set(taskId, task);
    return { ...task };
  }

  async claimDeriveTask(
    taskId: bigint,
    opts: ClaimDeriveTaskOptions,
  ): Promise<StoredDeriveTask | null> {
    const task = this.deriveTasks.get(taskId);
    // Compare-and-set on status='queued' (the serial in-memory analogue of the Prisma conditional
    // UPDATE). A task already running/finished/absent is not claimable → null.
    if (!task || task.status !== 'queued') return null;
    const now = opts.now ?? Date.now();
    task.status = 'running';
    task.attempts += 1;
    task.fencingToken = opts.fencingToken;
    task.leaseExpires = new Date(now + opts.leaseMs);
    task.startedAt = new Date(now);
    return { ...task };
  }

  async completeDeriveTask(taskId: bigint, opts?: { fencingToken?: bigint }): Promise<void> {
    const task = this.deriveTasks.get(taskId);
    if (!task) return;
    if (opts?.fencingToken !== undefined && task.fencingToken !== opts.fencingToken) return;
    task.status = 'completed';
    task.finishedAt = new Date();
    task.error = null;
  }

  async failDeriveTask(
    taskId: bigint,
    error: string,
    opts?: { fencingToken?: bigint },
  ): Promise<void> {
    const task = this.deriveTasks.get(taskId);
    if (!task) return;
    if (opts?.fencingToken !== undefined && task.fencingToken !== opts.fencingToken) return;
    task.status = 'failed';
    task.finishedAt = new Date();
    task.error = error;
  }

  /** Read a derive task back (test seam; no interface method needs it on the hot path). */
  getDeriveTask(taskId: bigint): StoredDeriveTask | undefined {
    const t = this.deriveTasks.get(taskId);
    return t ? { ...t } : undefined;
  }
}

/** For an item whose mediatype nobody chose: work it out again from its own current files. */
function reguessMediatype(item: StoredItem): void {
  if (!item.mediatypeGuessed || item.mediatype === 'collection') return;
  const own = [...item.files.values()]
    .filter((f) => f.currentRevision?.state === 'complete' && f.currentRevision.source === 'original')
    .map((f) => ({ name: f.filename, size: f.currentRevision!.size }));
  item.mediatype = guessMediatype(own);
}
