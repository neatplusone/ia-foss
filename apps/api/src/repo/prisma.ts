import { randomUUID } from 'node:crypto';
import { descriptionSummary } from './plain-text.js';
import { cleanFileMeta, type FileMeta } from './fileMeta.js';
import { Prisma, type PrismaClient } from '@ia-foss/db';
import {
  addedFileConflict,
  fieldsToMap,
  foldersOfName,
  fitsStorageQuota,
  guessMediatype,
  isUnlimited,
  storageChargeBytes,
  storageHeadroom,
  streamByteCap,
  type MetadataMap,
} from '@ia-foss/core';
import {
  decodeScrapeCursor,
  effectiveDownloads,
  encodeScrapeCursor,
  facetFieldsFromMetadata,
  AddedNameError,
  ItemDarkenedError,
  ItemNotOwnedError,
  ItemExistsError,
  IdentifierHeldError,
  ContentGoneError,
  DELETED_NAME_HELD_MS,
  QuotaExceededError,
  type ClaimDeriveTaskOptions,
  type CollectionStats,
  type CreateDeriveTaskInput,
  type EnsureItemInput,
  type FillRevisionDetailsInput,
  type ItemRepository,
  type MediatypeFacet,
  type MetaFilters,
  type OwnedItemDoc,
  type PutRevisionInput,
  type ScrapeOptions,
  type ScrapeResult,
  type SearchDoc,
  type SearchQuery,
  type ValueFacetKey,
  type ValueFacets,
  type SearchResult,
  type SearchSort,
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

type RawDocRow = {
  identifier: string;
  mediatype: string;
  title: string;
  downloads: string | null;
  views: number;
  favorites: number;
  download_count: number;
};

/**
 * Effective-downloads SQL: the SAME merged value the `doc` projection displays (`toSearchDoc`,
 * via the shared `effectiveDownloads` policy) — the FIRST authored `downloads` metadata value when
 * it is digits-only, else the live `downloadCount` column. Used by BOTH the ORDER BY (below) and
 * the projection, so `sort=downloads` ranks by exactly the number each row shows (STATS-05).
 *
 * The cast is `::numeric`, NOT `::bigint` (REINSPECT-04): the digits-only guard admits strings
 * beyond the signed-64-bit range (e.g. an imported `9223372036854775808`), and `::bigint` would
 * overflow and raise, 500-ing EVERY download-sorted browse/full-text query for all callers.
 * `numeric` is arbitrary-precision, so any digit string orders without overflow. `doc.downloads`
 * is already the first authored value (see the `array_agg(... ORDER BY idx) FILTER` projection).
 */
const EFFECTIVE_DOWNLOADS_SQL = Prisma.sql`(CASE WHEN doc.downloads ~ '^[0-9]+$' THEN doc.downloads::numeric ELSE doc.download_count END)`;

/** ORDER-BY fragment (sans the `ORDER BY` keyword) for an explicit sort, over the raw `doc`
 *  projection; `undefined` ⇒ let the caller keep its default (relevance / identifier). Downloads
 *  orders by the merged effective value (metadata when a plain integer, else the live column) so the
 *  ranking matches the displayed count. */
function sortOrderSql(sort: SearchSort | undefined): Prisma.Sql | undefined {
  if (!sort) return undefined;
  const dir = sort.dir === 'asc' ? Prisma.sql`ASC` : Prisma.sql`DESC`;
  if (sort.field === 'downloads') {
    return Prisma.sql`${EFFECTIVE_DOWNLOADS_SQL} ${dir}, doc.identifier ASC`;
  }
  return Prisma.sql`doc.created_at ${dir}, doc.identifier ASC`;
}

function toSearchDoc(r: RawDocRow): SearchDoc {
  // Display side of EFFECTIVE_DOWNLOADS_SQL via the shared `effectiveDownloads` policy (digits-only
  // metadata, FIRST authored value, else the live column) — the SQL projects `doc.downloads` as that
  // first authored value, so display and the ORDER BY key stay in lockstep (REINSPECT-03).
  return {
    identifier: r.identifier,
    title: r.title,
    mediatype: r.mediatype,
    downloads: effectiveDownloads(r.downloads, Number(r.download_count)),
    views: Number(r.views),
    favorites: Number(r.favorites),
  };
}

/**
 * Postgres-backed ItemRepository (CONTRACT §6, D24), implemented over `@ia-foss/db`
 * (`getPrisma()`). Slots behind the same `ItemRepository` interface as the in-memory
 * double, so no route touches the DB directly; `buildServer` picks this when a real
 * DATABASE_URL is present and keeps the in-memory repo as the test/dev default.
 *
 * Tables: `items.item` / `items.item_file` / `items.file_revision` / `items.metadata_field`.
 * Overwrite = new revision + current-pointer flip (D24, CONTRACT §6.2): a re-PUT of a
 * filename inserts `revision = max+1`, then the `item_file.current_revision_id` pointer flips
 * to it inside one transaction, so a reader never sees a half-written revision. Old revisions
 * are retained (history/fixity), never deleted on overwrite.
 *
 * `mediatype` is a first-class Item column (§6.1), not a `metadata_field` row; the IA
 * serializer re-emits it from the column, so it is deliberately NOT persisted as metadata.
 * `item_size` is recomputed (sum of current complete revision sizes, §6.1) on overwrite/delete.
 */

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
 * Metadata keys the profile-grid ORM paths (`search` uploader browse + `listOwnedItems`) select so a
 * doc can carry the display title, the effective-downloads value, AND the client-side facet fields
 * (subject/creator/collection/language + the year sources date/publicdate). Narrowed on purpose —
 * the facet rail needs only these, never the full metadata row set.
 */
const PROFILE_META_KEYS = [
  'title',
  'downloads',
  'subject',
  'creator',
  'collection',
  'language',
  'year',
  'date',
  'publicdate',
  'addeddate',
];

/** The keys to load for a search page: the list fields, plus `description` only when asked for. */
function listMetaKeys(withDescription: boolean | undefined): string[] {
  return withDescription ? [...PROFILE_META_KEYS, 'description'] : PROFILE_META_KEYS;
}

/** Build a {@link MetadataMap} from a profile doc's selected metadata rows (ordered by `idx`). */
function metaMap(rows: { key: string; value: string; idx: number }[]): MetadataMap {
  return fieldsToMap(rows.map((m) => ({ key: m.key, value: m.value, idx: m.idx })));
}

type FileRow = { fileId: string; filename: string; downloadCount: number };

/** A file_revision row as RevisionRow wants it, for raw queries over `r` (enums as text). */
const REVISION_COLUMNS = Prisma.sql`r.id, r.revision, r.source::text AS source, r."payloadSha256", r.md5,
  r.sha1, r.size, r.format, r.mtime, r."fileMeta", r."derivedFromId", r.state::text AS state, r."createdAt"`;

type RevisionRow = {
  id: string;
  revision: number;
  source: string;
  payloadSha256: string;
  md5: string;
  sha1: string;
  size: bigint;
  format: string | null;
  mtime: Date | null;
  fileMeta: unknown;
  derivedFromId: string | null;
  state: string;
  createdAt: Date;
};

function toStoredRevision(r: RevisionRow): StoredRevision {
  const rev: StoredRevision = {
    id: r.id,
    revision: r.revision,
    source: r.source as StoredRevision['source'],
    sha256: r.payloadSha256,
    md5: r.md5,
    sha1: r.sha1,
    size: r.size,
    state: r.state as StoredRevision['state'],
    createdAt: r.createdAt,
  };
  if (r.format !== null) rev.format = r.format;
  if (r.mtime !== null) rev.mtime = r.mtime;
  // Held to the allow-list on the way out too, whatever the row holds.
  const fileMeta = cleanFileMeta(r.fileMeta);
  if (fileMeta !== undefined) rev.fileMeta = fileMeta;
  if (r.derivedFromId !== null) rev.derivedFromId = r.derivedFromId;
  return rev;
}

/** Under the item-row lock: refuse a name the file editor may not add (see `addedFileConflict`). */
async function assertAddableLocked(tx: Prisma.TransactionClient, itemId: string, name: string): Promise<void> {
  const folders = foldersOfName(name);
  const [same, asFolder, onPath] = await Promise.all([
    tx.itemFile.findUnique({
      where: { itemId_filename: { itemId, filename: name } },
      select: { currentRevision: { select: { source: true } } },
    }),
    tx.itemFile.findFirst({ where: { itemId, filename: { startsWith: `${name}/` } }, select: { id: true } }),
    folders.length === 0
      ? Promise.resolve(null)
      : tx.itemFile.findFirst({ where: { itemId, filename: { in: folders } }, select: { filename: true } }),
  ]);
  const problem = addedFileConflict(name, {
    derived: same?.currentRevision?.source === 'derivative',
    isFolder: asFolder !== null,
    fileOnPath: onPath?.filename ?? null,
  });
  if (problem) throw new AddedNameError(problem);
}

export class PrismaItemRepository implements ItemRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  /**
   * Stored contents are shared between files and removed once nothing points at them (after an item
   * is deleted — repo/itemDelete.ts). Given the store, a new file is recorded only while its
   * content is still there: the check runs under the same per-content lock the removal takes, so a
   * file can never be left pointing at content that was removed while it was being uploaded.
   */
  private contentStore: { stat(sha256: string): Promise<unknown | null> } | null = null;
  watchContent(store: { stat(sha256: string): Promise<unknown | null> }): this {
    this.contentStore = store;
    return this;
  }

  async getItem(identifier: string, opts?: ItemLoadOptions): Promise<StoredItem | null> {
    return this.load(this.prisma, identifier, opts?.onlyFiles, opts?.currentOnly === true);
  }

  async search(query: SearchQuery): Promise<SearchResult> {
    // An invalid mediatype filter matches nothing (the enum column would reject it).
    if (query.mediatype && !MEDIATYPES.has(query.mediatype)) return { numFound: 0, docs: [] };

    // Text present ⇒ ranked Postgres full-text search (weighted title/identifier/body);
    // text absent ⇒ a plain browse of public+active (optionally mediatype-filtered), ordered
    // by identifier. Authz (public+active) is applied in SQL BEFORE the rows limit in both
    // paths (CONTRACT §6/§4, D16′).
    if (query.text) {
      return this.searchFulltext(
        query.text,
        query.mediatype,
        query,
        query.uploader,
        query.sort,
        query.rows,
        query.start ?? 0,
        query.withDescription,
      );
    }

    // Browse by downloads needs ordering on the `downloads` metadata value (not a column), so it
    // goes through a raw query; the other orderings are plain column sorts via Prisma.
    if (query.sort?.field === 'downloads') {
      return this.browseByDownloads(
        query.mediatype,
        query,
        query.uploader,
        query.sort.dir,
        query.rows,
        query.start ?? 0,
        query.withDescription,
      );
    }

    // `darkenedAt: null` excludes DARKENED items (moderation 451) from search, exactly as the
    // public+active authz filter does for non-public items (D27 — per-item exclusion).
    const where: Prisma.ItemWhereInput = { visibility: 'public', state: 'active', darkenedAt: null };
    if (query.mediatype) where.mediatype = query.mediatype as never;
    // `uploader:<userId>` ⇒ keep only this user's uploads (the profile grid).
    if (query.uploader) where.createdById = query.uploader;
    // `collection:<id>` ⇒ keep only members (items with a `collection` metadata row == id).
    // Repeated collection clauses AND together, so require a membership row per id.
    const metaAnd = metaFilterWhere(query);
    if (metaAnd.length > 0) where.AND = metaAnd;
    const orderBy: Prisma.ItemOrderByWithRelationInput =
      query.sort?.field === 'addeddate'
        ? { createdAt: query.sort.dir }
        : { identifier: 'asc' };

    // Field and year clauses follow rules the ORM cannot express exactly (trimmed, case-blind
    // equality with no wildcard meaning; the derived year), so the page of ids and the count come
    // from the one SQL rule (`metaFilterSql`) and the ORM only loads those rows.
    const yearPage = needsSqlFilter(query) ? await this.yearBrowsePage(query, orderBy) : undefined;
    const [numFound, found] = await Promise.all([
      yearPage ? Promise.resolve(yearPage.numFound) : this.prisma.item.count({ where }),
      this.prisma.item.findMany({
        // The authz predicate is repeated on the load: an item made private or removed between
        // the two reads must not be returned.
        where: yearPage
          ? { id: { in: yearPage.ids }, visibility: 'public', state: 'active', darkenedAt: null }
          : where,
        ...(yearPage ? {} : { skip: query.start ?? 0, take: query.rows }),
        orderBy,
        include: {
          metadata: {
            where: { key: { in: listMetaKeys(query.withDescription) } },
            orderBy: { idx: 'asc' },
          },
        },
      }),
    ]);
    const items = found;

    const docs: SearchDoc[] = items.map((it) => {
      const title = it.metadata.find((m) => m.key === 'title')?.value ?? it.identifier;
      // FIRST authored `downloads` value — the include is ordered by `idx asc`, so `.find` returns
      // the lowest-idx row. Same shared policy (digits-only, else the live column) the SQL + memory
      // paths use (REINSPECT-03).
      const downloadsMeta = it.metadata.find((m) => m.key === 'downloads')?.value;
      const meta = metaMap(it.metadata);
      const description = query.withDescription ? descriptionSummary(meta['description']) : undefined;
      return {
        identifier: it.identifier,
        title,
        mediatype: it.mediatype,
        downloads: effectiveDownloads(downloadsMeta, it.downloadCount),
        views: it.viewCount,
        favorites: it.favoriteCount,
        // Archived timestamp for the profile list/compact "Archived" column: IA `addeddate`/
        // `publicdate`, else the item's creation time.
        addeddate: meta['addeddate']?.[0] ?? meta['publicdate']?.[0] ?? it.createdAt.toISOString(),
        // Optional facet fields for the profile grid (archive.org Filters rail). Only this browse
        // path (the uploader grid uses `sort=-addeddate`, no text) projects them; the raw-SQL
        // scrape/full-text/download paths serve other surfaces and leave them undefined.
        ...facetFieldsFromMetadata(meta),
        ...(description !== undefined ? { description } : {}),
      };
    });
    return { numFound, docs };
  }

  /** The id page + total for a no-text browse that carries a `year:` clause (see `search`). */
  private async yearBrowsePage(
    query: SearchQuery,
    orderBy: Prisma.ItemOrderByWithRelationInput,
  ): Promise<{ numFound: number; ids: string[] }> {
    const mt = query.mediatype ?? null;
    const up = query.uploader ?? null;
    const where = Prisma.sql`
      FROM "items"."item" i
      WHERE i."visibility" = 'public' AND i."state" = 'active' AND i."darkenedAt" IS NULL
        AND (${mt}::text IS NULL OR i."mediatype"::text = ${mt})
        AND (${up}::text IS NULL OR i."createdById" = ${up})
        ${metaFilterSql(query)}`;
    const order =
      orderBy.createdAt === 'desc'
        ? Prisma.sql`i."createdAt" DESC`
        : orderBy.createdAt === 'asc'
          ? Prisma.sql`i."createdAt" ASC`
          : Prisma.sql`i."identifier" ASC`;
    const [count, page] = await Promise.all([
      this.prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`SELECT count(*)::bigint AS n ${where}`),
      this.prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT i."id" ${where} ORDER BY ${order} LIMIT ${query.rows} OFFSET ${query.start ?? 0}`),
    ]);
    return { numFound: Number(count[0]?.n ?? 0n), ids: page.map((r) => r.id) };
  }

  /**
   * Keyset-paginated scrape (`/services/search/v1/scrape`). Applies the EXACT SAME authz + query
   * filter as `search` (public+active, non-darkened, + mediatype/collection/uploader/text) — scrape
   * is NOT a looser query path — and pages by a STABLE keyset over `identifier` using the
   * `COLLATE "C"` (byte-order) collation, which equals the in-memory repo's code-unit `<`/`>` over
   * the ASCII identifier charset (CONTRACT §6.1), so both repos deliver the same page sequence and
   * interchangeable cursors. `total` is the full authz-filtered match count, independent of the
   * cursor. A malformed cursor throws {@link BadCursorError} (→ 400 at the route), never a bypass.
   * `query.rows`/`query.sort` are ignored: paging is by `count` + the identifier keyset.
   */
  async scrape(query: SearchQuery, opts: ScrapeOptions): Promise<ScrapeResult> {
    // Decode the cursor FIRST so a malformed token is a clean error, never a silent page-1 reset.
    const after = opts.cursor !== undefined ? decodeScrapeCursor(opts.cursor) : undefined;
    // Invalid mediatype matches nothing (the enum column would reject it) — parity with `search`.
    if (query.mediatype && !MEDIATYPES.has(query.mediatype)) return { items: [], total: 0 };
    if (query.text) return this.scrapeFulltext(query, opts.count, after);
    return this.scrapeBrowse(query, opts.count, after);
  }

  /** The scrape `total` only (`total_only=true`): run JUST the count query, skipping the keyset page
   *  (and the cursor — the total is cursor-independent). Reuses the exact same doc CTE + match
   *  predicate as the paged path via {@link scrapeBrowseCte}/{@link scrapeFulltextCte}, so the number
   *  equals the `total` a full `scrape` of the same query returns, for a fraction of the work. */
  async scrapeCount(query: SearchQuery): Promise<number> {
    if (query.mediatype && !MEDIATYPES.has(query.mediatype)) return 0;
    if (query.text) {
      const { docCte, matchFrom } = this.scrapeFulltextCte(query);
      const rows = await this.prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`
        ${docCte}
        SELECT count(*)::bigint AS n ${matchFrom}`);
      return Number(rows[0]?.n ?? 0n);
    }
    const docCte = this.scrapeBrowseCte(query);
    const rows = await this.prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`
      ${docCte}
      SELECT count(*)::bigint AS n FROM doc`);
    return Number(rows[0]?.n ?? 0n);
  }

  /** Scrape page for a no-text query: the SAME authz + mediatype/collection/uploader WHERE as the
   *  plain `search` browse, ordered by `identifier COLLATE "C" ASC` and keyset-advanced past the
   *  cursor. `total` is counted over the un-paged match set. */
  /** The browse-path `doc` CTE (no free text): verbatim authz + mediatype/uploader/collection WHERE,
   *  identical to `browseByDownloads`/`search`, so the matched set is the same. Shared by the paged
   *  scrape and the count-only `scrapeCount` so their filters can never drift. */
  private scrapeBrowseCte(query: SearchQuery): Prisma.Sql {
    const mt = query.mediatype ?? null;
    const up = query.uploader ?? null;
    const collFilter = metaFilterSql(query);
    return Prisma.sql`
      WITH doc AS (
        SELECT
          i."id" AS id,
          i."identifier" AS identifier,
          i."mediatype"::text AS mediatype,
          i."viewCount" AS views,
          i."favoriteCount" AS favorites,
          i."downloadCount" AS download_count,
          COALESCE(MAX(CASE WHEN m."key" = 'title' THEN m."value" END), i."identifier") AS title,
          (array_agg(m."value" ORDER BY m."idx") FILTER (WHERE m."key" = 'downloads'))[1] AS downloads
        FROM "items"."item" i
        LEFT JOIN "items"."metadata_field" m ON m."itemId" = i."id"
        WHERE i."visibility" = 'public'
          AND i."state" = 'active'
          AND i."darkenedAt" IS NULL
          AND (${mt}::text IS NULL OR i."mediatype"::text = ${mt})
          AND (${up}::text IS NULL OR i."createdById" = ${up})
          ${collFilter}
        GROUP BY i."id", i."identifier", i."mediatype"
      )`;
  }

  private async scrapeBrowse(
    query: SearchQuery,
    count: number,
    after: string | undefined,
  ): Promise<ScrapeResult> {
    // Same `doc` projection as `browseByDownloads` (verbatim authz + filter WHERE), so the match set
    // is identical to `search`. The keyset predicate lives in the OUTER query so `total` (the count
    // below) stays independent of the cursor position.
    const docCte = this.scrapeBrowseCte(query);
    const afterWhere =
      after !== undefined ? Prisma.sql`WHERE doc.identifier COLLATE "C" > ${after}` : Prisma.empty;

    const [countRows, pageRows] = await Promise.all([
      this.prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`
        ${docCte}
        SELECT count(*)::bigint AS n FROM doc`),
      this.prisma.$queryRaw<RawDocRow[]>(Prisma.sql`
        ${docCte}
        SELECT doc.identifier, doc.mediatype, doc.title, doc.downloads,
               doc.views, doc.favorites, doc.download_count
        FROM doc
        ${afterWhere}
        ORDER BY doc.identifier COLLATE "C" ASC
        LIMIT ${count + 1}`),
    ]);
    return this.buildScrapePage(pageRows, Number(countRows[0]?.n ?? 0n), count);
  }

  /** Scrape page for a free-text query: the SAME ranked-FTS match set as `searchFulltext` (identical
   *  weighted `tsvector` + `websearch_to_tsquery` filter), but ordered by `identifier COLLATE "C"`
   *  (a stable keyset) rather than `ts_rank` — scrape is complete enumeration, not relevance, so a
   *  stable total order matters more than the ranking. Filtering is identical to advancedsearch. */
  /** The full-text `doc` CTE + the `FROM doc, websearch_to_tsquery(...) WHERE doc.tsv @@ q` match
   *  clause, verbatim from `searchFulltext` (title=A, identifier=B, desc/subject/creator=C). Returned
   *  as a pair so both the paged scrape and `scrapeCount` apply the IDENTICAL match predicate (any
   *  drift would make `total` disagree with the page). */
  private scrapeFulltextCte(query: SearchQuery): { docCte: Prisma.Sql; matchFrom: Prisma.Sql } {
    const text = query.text!;
    const mt = query.mediatype ?? null;
    const up = query.uploader ?? null;
    const collFilter = metaFilterSql(query);
    const docCte = Prisma.sql`
      WITH doc AS (
        SELECT
          i."id" AS id,
          i."identifier" AS identifier,
          i."mediatype"::text AS mediatype,
          i."viewCount" AS views,
          i."favoriteCount" AS favorites,
          i."downloadCount" AS download_count,
          COALESCE(MAX(CASE WHEN m."key" = 'title' THEN m."value" END), i."identifier") AS title,
          (array_agg(m."value" ORDER BY m."idx") FILTER (WHERE m."key" = 'downloads'))[1] AS downloads,
          setweight(to_tsvector('english',
            COALESCE(string_agg(CASE WHEN m."key" = 'title' THEN m."value" END, ' '), '')), 'A')
          || setweight(to_tsvector('english', i."identifier"), 'B')
          || setweight(to_tsvector('english',
            COALESCE(string_agg(
              CASE WHEN m."key" IN ('description', 'subject', 'creator') THEN m."value" END, ' '),
              '')), 'C') AS tsv
        FROM "items"."item" i
        LEFT JOIN "items"."metadata_field" m ON m."itemId" = i."id"
        WHERE i."visibility" = 'public'
          AND i."state" = 'active'
          AND i."darkenedAt" IS NULL
          AND (${mt}::text IS NULL OR i."mediatype"::text = ${mt})
          AND (${up}::text IS NULL OR i."createdById" = ${up})
          ${collFilter}
        GROUP BY i."id", i."identifier", i."mediatype"
      )`;
    const matchFrom = Prisma.sql`FROM doc, websearch_to_tsquery('english', ${text}) q
        WHERE doc.tsv @@ q`;
    return { docCte, matchFrom };
  }

  private async scrapeFulltext(
    query: SearchQuery,
    count: number,
    after: string | undefined,
  ): Promise<ScrapeResult> {
    const { docCte, matchFrom } = this.scrapeFulltextCte(query);
    const afterAnd =
      after !== undefined ? Prisma.sql`AND doc.identifier COLLATE "C" > ${after}` : Prisma.empty;

    const [countRows, pageRows] = await Promise.all([
      this.prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`
        ${docCte}
        SELECT count(*)::bigint AS n ${matchFrom}`),
      this.prisma.$queryRaw<RawDocRow[]>(Prisma.sql`
        ${docCte}
        SELECT doc.identifier, doc.mediatype, doc.title, doc.downloads,
               doc.views, doc.favorites, doc.download_count
        ${matchFrom}
        ${afterAnd}
        ORDER BY doc.identifier COLLATE "C" ASC
        LIMIT ${count + 1}`),
    ]);
    return this.buildScrapePage(pageRows, Number(countRows[0]?.n ?? 0n), count);
  }

  /** Turn a `count+1`-row keyset fetch into a {@link ScrapeResult}: if the extra row came back, more
   *  pages remain — drop it and emit the cursor over the last DELIVERED identifier; otherwise this is
   *  the last page and the cursor is omitted (what terminates the client's paging loop). */
  private buildScrapePage(pageRows: RawDocRow[], total: number, count: number): ScrapeResult {
    if (pageRows.length > count) {
      const page = pageRows.slice(0, count);
      const items = page.map((r) => toSearchDoc(r));
      return { items, total, nextCursor: encodeScrapeCursor(page[page.length - 1]!.identifier) };
    }
    return { items: pageRows.map((r) => toSearchDoc(r)), total };
  }

  /**
   * Adds what a result tile, list row and table row show beside the title (creator, date archived,
   * topics, collections, language) to docs that came from a raw-SQL page, which carries only the
   * ranking columns. One read for the page; the docs keep their order. The authz predicate is
   * repeated, so an item that stopped being public between the two reads gains nothing.
   */
  private async withListFields(docs: SearchDoc[], withDescription?: boolean): Promise<SearchDoc[]> {
    if (docs.length === 0) return docs;
    const items = await this.prisma.item.findMany({
      where: {
        identifier: { in: docs.map((d) => d.identifier) },
        visibility: 'public',
        state: 'active',
        darkenedAt: null,
      },
      include: {
        metadata: { where: { key: { in: listMetaKeys(withDescription) } }, orderBy: { idx: 'asc' } },
      },
    });
    const byId = new Map(items.map((it) => [it.identifier, it]));
    return docs.map((doc) => {
      const it = byId.get(doc.identifier);
      if (!it) return doc;
      const meta = metaMap(it.metadata);
      const description = withDescription ? descriptionSummary(meta['description']) : undefined;
      return {
        ...doc,
        addeddate: meta['addeddate']?.[0] ?? meta['publicdate']?.[0] ?? it.createdAt.toISOString(),
        ...facetFieldsFromMetadata(meta),
        ...(description !== undefined ? { description } : {}),
      };
    });
  }

  async listOwnedItems(userId: string): Promise<OwnedItemDoc[]> {
    // Strictly owner-scoped and NOT authz-filtered: unlike `search`, this returns the owner's items
    // at EVERY visibility and state (darkened included). The `createdById` equality is the whole
    // gate; an empty id (never a real owner) matches nothing, mirroring the route's guard.
    if (!userId) return [];
    const items = await this.prisma.item.findMany({
      where: { createdById: userId },
      orderBy: [{ createdAt: 'desc' }, { identifier: 'asc' }],
      include: {
        metadata: { where: { key: { in: PROFILE_META_KEYS } }, orderBy: { idx: 'asc' } },
      },
    });
    return items.map((it) => {
      const title = it.metadata.find((m) => m.key === 'title')?.value ?? it.identifier;
      // FIRST authored `downloads` value (include ordered by idx asc) via the shared policy — same
      // display rule as `search` (REINSPECT-03).
      const downloadsMeta = it.metadata.find((m) => m.key === 'downloads')?.value;
      const meta = metaMap(it.metadata);
      return {
        identifier: it.identifier,
        title,
        mediatype: it.mediatype,
        downloads: effectiveDownloads(downloadsMeta, it.downloadCount),
        views: it.viewCount,
        favorites: it.favoriteCount,
        // Archived timestamp for the owner grid's list/compact "Archived" column (same rule as the
        // public search doc).
        addeddate: meta['addeddate']?.[0] ?? meta['publicdate']?.[0] ?? it.createdAt.toISOString(),
        visibility: it.visibility as OwnedItemDoc['visibility'],
        state: it.state as OwnedItemDoc['state'],
        darkened: it.darkenedAt != null,
        // Same facet projection as the public search doc, so the owner's grid facets identically.
        ...facetFieldsFromMetadata(meta),
      };
    });
  }

  /**
   * Ranked full-text search over public+active items (CONTRACT §6). One weighted `tsvector`
   * per item: title=A, identifier=B, description/subject/creator=C, built with the `english`
   * config (stemming + stopwords) so `time` matches "The Time Machine". The user text is parsed
   * by `websearch_to_tsquery` (quotes, `-exclude`, `or`), and results order by `ts_rank` then
   * identifier. Authz (`visibility='public' AND state='active'`) and the optional mediatype
   * filter live in the shared `WHERE`, applied BEFORE the LIMIT (D16′). numFound is the full
   * authz-filtered match count. The `mediatype::text IS NULL OR …` guard keeps one query shape
   * for both the filtered and unfiltered cases. An all-stopword query yields an empty tsquery
   * (matches nothing) — the intended FTS semantics.
   */
  private async searchFulltext(
    text: string,
    mediatype: string | undefined,
    filters: MetaFilters,
    uploader: string | undefined,
    sort: SearchSort | undefined,
    rows: number,
    start: number,
    withDescription?: boolean,
  ): Promise<SearchResult> {
    const mt = mediatype ?? null;
    const up = uploader ?? null;
    const collFilter = metaFilterSql(filters);

    // Shared doc projection: one row per public+active item with its weighted tsvector, display
    // title, downloads, engagement counts, and creation time. Reused by the count and the page query
    // so their match sets agree.
    const docCte = Prisma.sql`
      WITH doc AS (
        SELECT
          i."identifier" AS identifier,
          i."mediatype"::text AS mediatype,
          i."createdAt" AS created_at,
          i."viewCount" AS views,
          i."favoriteCount" AS favorites,
          i."downloadCount" AS download_count,
          COALESCE(MAX(CASE WHEN m."key" = 'title' THEN m."value" END), i."identifier") AS title,
          -- FIRST authored downloads value (lowest idx), NOT MAX -- the single effective-downloads
          -- policy (REINSPECT-03): display and the ORDER BY must agree on which multivalue wins.
          (array_agg(m."value" ORDER BY m."idx") FILTER (WHERE m."key" = 'downloads'))[1] AS downloads,
          setweight(to_tsvector('english',
            COALESCE(string_agg(CASE WHEN m."key" = 'title' THEN m."value" END, ' '), '')), 'A')
          || setweight(to_tsvector('english', i."identifier"), 'B')
          || setweight(to_tsvector('english',
            COALESCE(string_agg(
              CASE WHEN m."key" IN ('description', 'subject', 'creator') THEN m."value" END, ' '),
              '')), 'C') AS tsv
        FROM "items"."item" i
        LEFT JOIN "items"."metadata_field" m ON m."itemId" = i."id"
        WHERE i."visibility" = 'public'
          AND i."state" = 'active'
          AND i."darkenedAt" IS NULL
          AND (${mt}::text IS NULL OR i."mediatype"::text = ${mt})
          AND (${up}::text IS NULL OR i."createdById" = ${up})
          ${collFilter}
        GROUP BY i."id", i."identifier", i."mediatype"
      )`;

    // Default: relevance (ts_rank). An explicit sort orders BEFORE the LIMIT so "top N" is global.
    const orderBy = sortOrderSql(sort) ?? Prisma.sql`ts_rank(doc.tsv, q) DESC, doc.identifier ASC`;

    const [countRows, pageRows] = await Promise.all([
      this.prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`
        ${docCte}
        SELECT count(*)::bigint AS n
        FROM doc, websearch_to_tsquery('english', ${text}) q
        WHERE doc.tsv @@ q`),
      this.prisma.$queryRaw<RawDocRow[]>(Prisma.sql`
        ${docCte}
        SELECT doc.identifier, doc.mediatype, doc.title, doc.downloads,
               doc.views, doc.favorites, doc.download_count
        FROM doc, websearch_to_tsquery('english', ${text}) q
        WHERE doc.tsv @@ q
        ORDER BY ${orderBy}
        LIMIT ${rows} OFFSET ${start}`),
    ]);

    const numFound = Number(countRows[0]?.n ?? 0n);
    const docs: SearchDoc[] = await this.withListFields(
      pageRows.map((r) => toSearchDoc(r)),
      withDescription,
    );
    return { numFound, docs };
  }

  /**
   * Browse (no text) ordered by the `downloads` metadata value. Downloads live in
   * `metadata_field`, not a column, so this takes the same raw `doc` projection as full-text and
   * orders by the numeric download count BEFORE the LIMIT (non-numeric/absent ⇒ 0). numFound is
   * the full authz-filtered count, independent of the page.
   */
  private async browseByDownloads(
    mediatype: string | undefined,
    filters: MetaFilters,
    uploader: string | undefined,
    dir: 'asc' | 'desc',
    rows: number,
    start: number,
    withDescription?: boolean,
  ): Promise<SearchResult> {
    const mt = mediatype ?? null;
    const up = uploader ?? null;
    const collFilter = metaFilterSql(filters);
    const docCte = Prisma.sql`
      WITH doc AS (
        SELECT
          i."identifier" AS identifier,
          i."mediatype"::text AS mediatype,
          i."createdAt" AS created_at,
          i."viewCount" AS views,
          i."favoriteCount" AS favorites,
          i."downloadCount" AS download_count,
          COALESCE(MAX(CASE WHEN m."key" = 'title' THEN m."value" END), i."identifier") AS title,
          -- FIRST authored downloads value (lowest idx), NOT MAX -- the single effective-downloads
          -- policy (REINSPECT-03): display and the ORDER BY must agree on which multivalue wins.
          (array_agg(m."value" ORDER BY m."idx") FILTER (WHERE m."key" = 'downloads'))[1] AS downloads
        FROM "items"."item" i
        LEFT JOIN "items"."metadata_field" m ON m."itemId" = i."id"
        WHERE i."visibility" = 'public'
          AND i."state" = 'active'
          AND i."darkenedAt" IS NULL
          AND (${mt}::text IS NULL OR i."mediatype"::text = ${mt})
          AND (${up}::text IS NULL OR i."createdById" = ${up})
          ${collFilter}
        GROUP BY i."id", i."identifier", i."mediatype"
      )`;

    const [countRows, pageRows] = await Promise.all([
      this.prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`
        ${docCte}
        SELECT count(*)::bigint AS n FROM doc`),
      this.prisma.$queryRaw<RawDocRow[]>(Prisma.sql`
        ${docCte}
        SELECT doc.identifier, doc.mediatype, doc.title, doc.downloads,
               doc.views, doc.favorites, doc.download_count
        FROM doc
        ORDER BY ${sortOrderSql({ field: 'downloads', dir })!}
        LIMIT ${rows} OFFSET ${start}`),
    ]);

    const numFound = Number(countRows[0]?.n ?? 0n);
    return {
      numFound,
      docs: await this.withListFields(pageRows.map((r) => toSearchDoc(r)), withDescription),
    };
  }

  async searchValueFacets(
    query: SearchQuery,
    keys: ValueFacetKey[],
    limit: number,
  ): Promise<ValueFacets> {
    const out: ValueFacets = {};
    for (const k of keys) out[k] = [];
    if (keys.length === 0) return out;
    if (query.mediatype && !MEDIATYPES.has(query.mediatype)) return out;
    // The match set is the one `scrape`/`scrapeCount` use (same CTEs), so counts can never
    // describe items the result list would not show.
    let hit: Prisma.Sql;
    if (query.text) {
      const { docCte, matchFrom } = this.scrapeFulltextCte(query);
      hit = Prisma.sql`${docCte}, hit AS (SELECT doc.id AS id ${matchFrom})`;
    } else {
      hit = Prisma.sql`${this.scrapeBrowseCte(query)}, hit AS (SELECT doc.id AS id FROM doc)`;
    }
    const metaKeys = keys.filter((k) => k !== 'year');
    // Counting is the one part of a search whose cost grows with the whole match set, and an
    // anonymous caller can ask for it on everything. It runs under a short statement timeout; when
    // it does not finish the lists are simply left empty (the results themselves are unaffected).
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw(Prisma.sql`SELECT set_config('statement_timeout', ${String(FACET_TIMEOUT_MS)}, true)`);
        if (metaKeys.length > 0) {
          // Topics, creators and languages are compared trimmed, so they are counted trimmed; a
          // collection id is matched exactly, so it is counted exactly as stored. A value holding
          // several topics (`a; b;`) counts once for each (see subjectParts).
          const rows = await tx.$queryRaw<{ key: string; value: string; n: bigint }[]>(Prisma.sql`
            ${hit}, counted AS (
              SELECT mv."key" AS key,
                     CASE WHEN mv."key" = 'collection' THEN pv.v
                          ELSE btrim(pv.v, ${FIELD_TRIM}) END AS value,
                     count(DISTINCT mv."itemId")::bigint AS n
              FROM hit JOIN "items"."metadata_field" mv ON mv."itemId" = hit.id
              CROSS JOIN LATERAL unnest(CASE WHEN mv."key" = 'subject' THEN string_to_array(mv."value", ';')
                                             ELSE ARRAY[mv."value"] END) AS pv(v)
              WHERE mv."key" IN (${Prisma.join(metaKeys)}) AND btrim(pv.v, ${FIELD_TRIM}) <> ''
              GROUP BY 1, 2
            ), ranked AS (
              SELECT key, value, n,
                     row_number() OVER (PARTITION BY key ORDER BY n DESC, value COLLATE "C" ASC) AS r
              FROM counted
            )
            SELECT key, value, n FROM ranked WHERE r <= ${limit} ORDER BY key, r`);
          for (const r of rows) out[r.key as ValueFacetKey]?.push({ value: r.value, count: Number(r.n) });
        }
        if (keys.includes('year')) {
          const rows = await tx.$queryRaw<{ value: string; n: bigint }[]>(Prisma.sql`
            ${hit}
            SELECT y.value AS value, count(*)::bigint AS n
            FROM (SELECT ${yearExprSql()} AS value FROM hit JOIN "items"."item" i ON i."id" = hit.id) y
            WHERE y.value IS NOT NULL
            GROUP BY y.value ORDER BY n DESC, y.value ASC LIMIT ${limit}`);
          out.year = rows.map((r) => ({ value: String(Number(r.value)), count: Number(r.n) }));
        }
      });
    } catch (err) {
      if (!isStatementTimeout(err)) throw err;
      for (const k of keys) out[k] = [];
    }
    return out;
  }

  async searchFacets(query: SearchQuery): Promise<MediatypeFacet[]> {
    const up = query.uploader ?? null;
    const collFilter = metaFilterSql(query);

    // Text present ⇒ group the SAME full-text match set by mediatype (a minimal doc CTE carrying
    // only the id, mediatype and weighted tsvector — the mediatype clause is intentionally omitted
    // so every type's count is returned). Authz + collection + uploader match the search path.
    if (query.text) {
      const rows = await this.prisma.$queryRaw<{ mediatype: string; n: bigint }[]>(Prisma.sql`
        WITH doc AS (
          SELECT
            i."mediatype"::text AS mediatype,
            setweight(to_tsvector('english',
              COALESCE(string_agg(CASE WHEN m."key" = 'title' THEN m."value" END, ' '), '')), 'A')
            || setweight(to_tsvector('english', i."identifier"), 'B')
            || setweight(to_tsvector('english',
              COALESCE(string_agg(
                CASE WHEN m."key" IN ('description', 'subject', 'creator') THEN m."value" END, ' '),
                '')), 'C') AS tsv
          FROM "items"."item" i
          LEFT JOIN "items"."metadata_field" m ON m."itemId" = i."id"
          WHERE i."visibility" = 'public'
            AND i."state" = 'active'
            AND i."darkenedAt" IS NULL
            AND (${up}::text IS NULL OR i."createdById" = ${up})
            ${collFilter}
          GROUP BY i."id", i."identifier", i."mediatype"
        )
        SELECT doc.mediatype AS mediatype, count(*)::bigint AS n
        FROM doc, websearch_to_tsquery('english', ${query.text}) q
        WHERE doc.tsv @@ q
        GROUP BY doc.mediatype`);
      return rows
        .map((r) => ({ mediatype: r.mediatype, count: Number(r.n) }))
        .sort((a, b) => b.count - a.count || a.mediatype.localeCompare(b.mediatype));
    }

    // Browse (no text): a plain GROUP BY over the same authz + collection + uploader WHERE, minus the
    // mediatype clause. `collection:<id>` ANDs a membership row per id (metadata, CONTRACT §6.1).
    // `darkenedAt: null` drops moderation-darkened items from the facet counts too (D27).
    const where: Prisma.ItemWhereInput = { visibility: 'public', state: 'active', darkenedAt: null };
    if (query.uploader) where.createdById = query.uploader;
    const metaAnd = metaFilterWhere(query);
    if (metaAnd.length > 0) where.AND = metaAnd;
    if (needsSqlFilter(query)) {
      const rows = await this.prisma.$queryRaw<{ mediatype: string; n: bigint }[]>(Prisma.sql`
        SELECT i."mediatype"::text AS mediatype, count(*)::bigint AS n
        FROM "items"."item" i
        WHERE i."visibility" = 'public' AND i."state" = 'active' AND i."darkenedAt" IS NULL
          AND (${up}::text IS NULL OR i."createdById" = ${up})
          ${collFilter}
        GROUP BY i."mediatype"`);
      return rows
        .map((r) => ({ mediatype: r.mediatype, count: Number(r.n) }))
        .sort((a, b) => b.count - a.count || a.mediatype.localeCompare(b.mediatype));
    }
    const groups = await this.prisma.item.groupBy({
      by: ['mediatype'],
      where,
      _count: { _all: true },
    });
    return groups
      .map((g) => ({ mediatype: g.mediatype as string, count: g._count._all }))
      .sort((a, b) => b.count - a.count || a.mediatype.localeCompare(b.mediatype));
  }

  async ensureItem(input: EnsureItemInput): Promise<StoredItem | null> {
    let created: boolean;
    try {
      created = await this.ensureItemTx(input);
    } catch (err) {
      // Concurrent-create race (addendum §SESSION-01): two writers both found the item absent
      // and both tried to INSERT; `identifier` is unique, so the loser's create violates the
      // constraint (P2002) and its whole transaction rolls back — crucially, NO metadata was
      // merged. The item now exists under the WINNER's ownership. We re-resolve and return it
      // as-is (no silent merge into another user's item); the route's ownership check then
      // rejects a cross-user collision with AccessDenied.
      if (
        input.createIfAbsent &&
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        // Create-or-nothing: someone else's create won, so this call made nothing.
        if (input.onlyIfAbsent) throw new ItemExistsError();
        return this.load(this.prisma, input.identifier, input.onlyFiles);
      }
      throw err;
    }
    if (!created) return null;
    return this.load(this.prisma, input.identifier, input.onlyFiles);
  }

  private async ensureItemTx(input: EnsureItemInput): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      let staffRecord: AuditEntry | undefined;
      let item = await tx.item.findUnique({ where: { identifier: input.identifier } });
      if (!item) {
        if (!input.createIfAbsent) return false;
        // A name whose item was deleted a short while ago is not given out again yet.
        const held = await tx.auditLog.findFirst({
          where: { action: 'item.delete', target: input.identifier, createdAt: { gt: new Date(Date.now() - DELETED_NAME_HELD_MS) } },
          select: { id: true },
        });
        if (held) throw new IdentifierHeldError();
        const chosen = input.mediatype ?? pickMediatype(input.metadata?.['mediatype']?.[0]);
        const mediatype = chosen ?? 'data';
        item = await tx.item.create({
          data: {
            identifier: input.identifier,
            // Match the in-memory default: an ias3-created item is active + public so it is
            // immediately readable/searchable. Callers override via `visibility`/metadata.
            mediatype: mediatype as never,
            // Nobody chose one (rclone, a bare `ia upload`): worked out from the files as they come.
            mediatypeGuessed: chosen == null,
            state: 'active',
            visibility: input.visibility ?? 'public',
            // Owner stamped at creation ONLY (addendum §SESSION-01); the merge branch below
            // never touches createdById, so a later write by the owner/admin keeps it intact.
            createdById: input.createdById ?? null,
          },
        });
      } else {
        // EXISTING item. WRITE FREEZE (#6): take the item-row lock and refuse the whole merge if the
        // item is darkened (ItemDarkenedError → 451). The lock serialises against a concurrent
        // moderation uphold, so a metadata/visibility write cannot land on an item mid-darken.
        if (input.onlyIfAbsent) throw new ItemExistsError();
        await lockItemRow(tx, item.id);
        // Read again under the lock: the owner now is what the checks below go by.
        const locked = await tx.item.findUnique({ where: { id: item.id } });
        // Deleted while we waited for the lock: nothing to write to.
        if (!locked) return false;
        item = locked;
        if (input.onlyIfOwnedBy != null && item.createdById !== input.onlyIfOwnedBy) {
          throw new ItemNotOwnedError();
        }
        await assertNotDarkenedLocked(tx, item.id);
        // Staff changing someone else's item: no unlocking, and a record written with the change.
        if (input.editor && !editsOwnItem(item, input.editor)) {
          const current = (await this.load(tx, input.identifier))!;
          staffRecord = staffEditRecord(current, input.metadata ?? {}, input.editor, input.visibility);
        }
        if (input.visibility != null) {
          // Authenticated visibility UPDATE on an EXISTING item (addendum §SESSION-03): set the
          // `visibility` COLUMN, never a metadata row, inside the same transaction as any metadata
          // merge below. The route authorized this change (owner/admin) first. A merge-only PUT
          // carries no `visibility` and leaves it untouched.
          await tx.item.update({
            where: { id: item.id },
            data: { visibility: input.visibility as never },
          });
        }
      }

      if (input.metadata?.['collection']?.length) {
        await lockCollectionMembers(tx, input.metadata['collection'], 'shared');
        if (input.collectionsMustExist) {
          // Under the lock a delete of the collection has either finished or not started.
          const had = new Set(
            (await tx.metadataField.findMany({ where: { itemId: item.id, key: 'collection' }, select: { value: true } })).map((m) => m.value),
          );
          const added = input.metadata['collection'].filter((c) => !had.has(c));
          if (added.length > 0) {
            const there = new Set(
              (await tx.item.findMany({ where: { identifier: { in: added }, mediatype: 'collection' }, select: { identifier: true } })).map((i) => i.identifier),
            );
            const gone = added.filter((c) => !there.has(c));
            if (gone.length > 0) throw new CollectionGoneError(gone);
          }
        }
      }
      if (input.metadata) {
        // "Replace provided keys" (parity with the in-memory repo): each provided key's rows
        // are replaced wholesale; keys not mentioned are left intact. mediatype → column;
        // identifier is the PK, never a metadata row.
        for (const [key, values] of Object.entries(input.metadata)) {
          if (key === 'mediatype' || key === 'identifier') continue;
          await tx.metadataField.deleteMany({ where: { itemId: item.id, key } });
          if (values.length) {
            await tx.metadataField.createMany({
              data: values.map((value, idx) => ({ itemId: item!.id, key, value, idx })),
            });
          }
        }
        const mt = pickMediatype(input.metadata['mediatype']?.[0]);
        // Given by the uploader: from now on it is theirs, not guessed (parity with the memory repo).
        if (mt) await tx.item.update({ where: { id: item.id }, data: { mediatype: mt as never, mediatypeGuessed: false } });
      }
      if (staffRecord) {
        await tx.auditLog.create({
          data: { actor: staffRecord.actor, action: staffRecord.action, target: input.identifier, detail: staffRecord.detail as never },
        });
      }
      return true;
    }, LOCKED_WRITE_TX);
  }

  async putFileRevision(input: PutRevisionInput): Promise<StoredRevision> {
    return this.prisma.$transaction(async (tx) => {
      // Before anything else, and before every other lock: hold this content against removal.
      await lockContent(tx, input.sha256, 'shared');
      if (this.contentStore && (await this.contentStore.stat(input.sha256)) === null) throw new ContentGoneError();
      const item = await tx.item.findUnique({ where: { identifier: input.identifier } });
      if (!item) throw new Error(`item not found: ${input.identifier}`);

      // Serialize item_size accounting on the item row. The importer publishes files for one
      // item CONCURRENTLY (default concurrency 2); without this lock two transactions each
      // recompute the total seeing only their own uncommitted file, then overwrite item_size
      // sequentially, dropping one file's bytes (TOCTOU — violates CONTRACT §6.1). Taking the
      // item-row lock here forces the second writer to block until the first commits, so its
      // later recompute sees every committed current revision.
      await lockItemRow(tx, item.id);
      // WRITE FREEZE (#6): under that lock, refuse the seal if the item is darkened. An upload that
      // began before a moderation uphold blocks on the lock above, then throws here (TOCTOU-safe) —
      // its bytes are never committed to a darkened item.
      await assertNotDarkenedLocked(tx, item.id);
      // Added from the file editor: the name is checked again as the item is now, under the lock.
      if (input.checkAdded) await assertAddableLocked(tx, item.id, input.filename);

      let file = await tx.itemFile.findUnique({
        where: { itemId_filename: { itemId: item.id, filename: input.filename } },
        include: {
          revisions: { select: { revision: true } },
          // The file's current complete-revision size is the overwrite CREDIT: an overwrite is
          // charged only the growth over the revision it replaces (CONTRACT §6.1, §SESSION-04).
          currentRevision: { select: { size: true, state: true } },
        },
      });
      if (!file) {
        file = await tx.itemFile.create({
          data: { itemId: item.id, filename: input.filename },
          include: {
            revisions: { select: { revision: true } },
            currentRevision: { select: { size: true, state: true } },
          },
        });
      }

      // STAGED QUOTA RESERVATION — authoritative reconciliation (addendum §SESSION-04).
      //
      // Atomicity argument (the single point where the cap is ENFORCED, so it cannot be bypassed
      // by a lying/omitted content-length or by concurrency):
      //  1. We already hold the item-row lock. We now take the per-OWNER quota-row lock (FOR
      //     UPDATE via INSERT…ON CONFLICT DO UPDATE). Global lock order is ALWAYS item-row →
      //     quota-row (here and in deleteFile), so there is no lock cycle ⇒ no deadlock. The
      //     quota row is the single serialization point for all of this owner's storage writes:
      //     two concurrent uploads by the same owner cannot both be inside this block at once.
      //  2. Under the lock we read the owner's COMMITTED truth = Σ itemSize over their items
      //     (READ COMMITTED: this sees every revision committed by a prior holder of this lock,
      //     because that holder committed before releasing the lock we just waited on). We also
      //     read the file's current-revision size UNDER the lock, so the overwrite credit is the
      //     real pre-PUT value.
      //  3. We charge the ACTUAL sealed size (not the client's declared content-length): charge =
      //     max(0, actualSize − currentRevisionSize). We exclude THIS upload's own staged
      //     reservation from the outstanding total, then test committed + otherReserved + charge
      //     ≤ cap. If it fails we throw QuotaExceededError → the WHOLE transaction rolls back: no
      //     revision is committed and the quota row is NOT mutated (so it is never left inflated;
      //     the route releases the stale reservation separately).
      //  4. If it fits, we create the revision, flip the current pointer, recompute item_size,
      //     then set storageBytes = committed + (actualSize − currentRevisionSize) (the fresh
      //     truth; a shrink lowers it) and consume this upload's reservation. Commit is the single
      //     visibility point. A second concurrent upload that then acquires the lock re-reads the
      //     now-higher committed truth and is rejected if the pair would exceed the cap — so two
      //     uploads can NEVER both pass and jointly exceed.
      let quotaCommit: (() => Promise<void>) | null = null;
      if (input.quota) {
        // WHO IS CHARGED: the item's owner AS IT IS NOW, read under the item-row lock — not the
        // account the caller saw before it staged its reservation. An administrator can move an
        // item to another account (repo/itemAdmin.ts) between an upload's reservation and this
        // commit; charging the account captured earlier would then count these bytes against
        // someone who no longer has the item and leave the new owner's total too low and its limit
        // unchecked. So: the limit is checked against, and the total written for, the present
        // owner; the reservation is given back to whoever holds it (`input.quota.userId`). When
        // the two are the same account (the ordinary case) this is exactly the single-row path
        // described above. Two quota rows are locked in account-id order, the same order the
        // transfer uses, so the two cannot deadlock.
        const payer = input.quota.userId;
        const held = input.quota.reservedCharge;
        const ownerRows = await tx.$queryRaw<{ createdById: string | null }[]>(
          Prisma.sql`SELECT "createdById" FROM "items"."item" WHERE "id" = ${item.id}`,
        );
        const owner = ownerRows[0]?.createdById ?? null;
        const moved = owner !== payer;
        const releasePayer = async () => {
          await tx.$executeRaw(Prisma.sql`
            UPDATE "items"."quota"
               SET "reservedBytes" = GREATEST(0::bigint, "reservedBytes" - ${held}::bigint),
                   "updatedAt" = now()
             WHERE "userId" = ${payer}
          `);
        };
        let ownerRow: { storageBytes: bigint; reservedBytes: bigint } | null = null;
        const toLock = [...new Set([...(owner ? [owner] : []), ...(moved && held > 0n ? [payer] : [])])].sort();
        for (const id of toLock) {
          if (id === owner) ownerRow = await lockQuotaRow(tx, id);
          // The former owner's row is only locked, never created: it exists if it holds a reservation.
          else await tx.$queryRaw(Prisma.sql`SELECT 1 FROM "items"."quota" WHERE "userId" = ${id} FOR UPDATE`);
        }
        if (owner && ownerRow) {
          const q = ownerRow;
          const committed = await ownerCommittedStorage(tx, owner);
          const currentSize =
            file.currentRevision && file.currentRevision.state === 'complete'
              ? file.currentRevision.size
              : 0n;
          const charge = storageChargeBytes(currentSize, input.size);
          // This upload's own reservation is only inside the owner's total when the owner holds it.
          const otherReserved = q.reservedBytes - (moved ? 0n : held);
          if (
            !fitsStorageQuota({
              cap: input.quota.cap,
              committedBytes: committed,
              reservedBytes: otherReserved > 0n ? otherReserved : 0n,
              charge,
            })
          ) {
            throw new QuotaExceededError();
          }
          const signedDelta = input.size - currentSize;
          quotaCommit = async () => {
            await tx.quota.update({
              where: { userId: owner },
              data: {
                storageBytes: committed + signedDelta,
                reservedBytes: otherReserved > 0n ? otherReserved : 0n,
              },
            });
            if (moved && held > 0n) await releasePayer();
          };
        } else if (held > 0n) {
          // The item has no owner any more (its account was deleted): nobody is charged.
          quotaCommit = releasePayer;
        }
      }

      const nextRevision =
        file.revisions.reduce((max, r) => Math.max(max, r.revision), 0) + 1;

      // The blob was sealed + verified upstream (blobStore.put, CONTRACT §8.4) before this
      // call, so the revision is written directly `complete`; the current pointer then flips
      // to it in the same transaction (D24: pointer flips only after complete).
      const fileMeta = cleanFileMeta(input.fileMeta);
      const rev = await tx.fileRevision.create({
        data: {
          itemId: item.id,
          fileId: file.id,
          revision: nextRevision,
          source: input.source ?? 'original',
          payloadSha256: input.sha256,
          md5: input.md5,
          sha1: input.sha1,
          size: input.size,
          format: input.format ?? null,
          mtime: input.mtime ?? null,
          ...(fileMeta !== undefined ? { fileMeta } : {}),
          // Derive lineage (D24): link a derivative to the ORIGINAL revision it was produced from.
          // Absent for an ordinary original upload. Only meaningful when source === 'derivative'.
          derivedFromId: input.derivedFromId ?? null,
          state: 'complete',
          uploadedById:
            (input.source ?? 'original') === 'original' ? (input.uploadedById ?? input.editor?.userId ?? null) : null,
        },
      });
      await tx.itemFile.update({
        where: { id: file.id },
        data: { currentRevisionId: rev.id },
      });
      await recomputeItemSize(tx, item.id);
      await reguessMediatype(tx, item.id);
      // Reconcile the owner's quota cache + consume the reservation AFTER item_size is recomputed,
      // so `committed + signedDelta` equals the fresh Σ itemSize for the owner.
      if (quotaCommit) await quotaCommit();
      // Staff adding to someone else's item: recorded with the revision, against the owner as it is
      // now (read under the item-row lock), so the two cannot part.
      if (input.editor) {
        const now = await tx.item.findUnique({ where: { id: item.id }, select: { createdById: true } });
        if (now && !editsOwnItem(now, input.editor)) {
          const record = staffUploadRecord(input.filename, nextRevision, rev.id, input.editor);
          await tx.auditLog.create({
            data: { actor: record.actor, action: record.action, target: input.identifier, detail: record.detail as never },
          });
        }
      }
      return toStoredRevision(rev);
    }, LOCKED_WRITE_TX);
  }

  async fillRevisionDetails(input: FillRevisionDetailsInput): Promise<boolean> {
    const fileMeta = cleanFileMeta(input.fileMeta);
    if (input.mtime === undefined && fileMeta === undefined) return false;
    return this.prisma.$transaction(async (tx) => {
      const item = await tx.item.findUnique({ where: { identifier: input.identifier } });
      if (!item) return false;
      // Under the item-row lock, like every other write to the item's files, so the revision that
      // is current when we look is still the current one when we write (and the darken freeze holds).
      await lockItemRow(tx, item.id);
      await assertNotDarkenedLocked(tx, item.id);
      const file = await tx.itemFile.findUnique({
        where: { itemId_filename: { itemId: item.id, filename: input.filename } },
        select: { currentRevisionId: true },
      });
      const id = file?.currentRevisionId;
      if (id == null) return false;
      // Each column is written only where it is still empty: a value already there is never replaced.
      let written = 0;
      if (input.mtime !== undefined) {
        const r = await tx.fileRevision.updateMany({
          where: { id, mtime: null },
          data: { mtime: input.mtime },
        });
        written += r.count;
      }
      if (fileMeta !== undefined) {
        const r = await tx.fileRevision.updateMany({
          where: { id, fileMeta: { equals: Prisma.DbNull } },
          data: { fileMeta },
        });
        written += r.count;
      }
      return written > 0;
    });
  }

  async patchFileMeta(input: PatchFileMetaInput): Promise<string | null> {
    const first = input.changes[0]?.filename ?? null;
    return this.prisma.$transaction(async (tx) => {
      const seen = await tx.item.findUnique({ where: { identifier: input.identifier }, select: { id: true } });
      if (!seen) return first;
      // Under the item-row lock, like every other write to the item's files: each change sees the
      // revision that is current then (an upload replacing it waits, or went first), the darken
      // freeze and the owner hold, and the whole write commits or none of it.
      await lockItemRow(tx, seen.id);
      const item = await tx.item.findUnique({ where: { id: seen.id }, select: { createdById: true } });
      if (!item) return first;
      if (input.onlyIfOwnedBy !== undefined && (item.createdById ?? null) !== (input.onlyIfOwnedBy ?? null)) {
        throw new ItemNotOwnedError();
      }
      await assertNotDarkenedLocked(tx, seen.id);
      const next = new Map<string, { revisionId: string; fileMeta: FileMeta | undefined }>();
      for (const { filename, apply } of input.changes) {
        let entry = next.get(filename);
        if (!entry) {
          const file = await tx.itemFile.findUnique({
            where: { itemId_filename: { itemId: seen.id, filename } },
            select: { currentRevision: { select: { id: true, fileMeta: true } } },
          });
          if (!file?.currentRevision) return filename;
          entry = { revisionId: file.currentRevision.id, fileMeta: cleanFileMeta(file.currentRevision.fileMeta) };
        }
        next.set(filename, { ...entry, fileMeta: cleanFileMeta(apply(entry.fileMeta ? { ...entry.fileMeta } : undefined)) });
      }
      for (const { revisionId, fileMeta } of next.values()) {
        await tx.fileRevision.update({ where: { id: revisionId }, data: { fileMeta: fileMeta ?? Prisma.DbNull } });
      }
      if (input.editor && !editsOwnItem(item, input.editor)) {
        const record = staffFileMetaRecord([...next.keys()], input.editor);
        await tx.auditLog.create({
          data: { actor: record.actor, action: record.action, target: input.identifier, detail: record.detail as never },
        });
      }
      return null;
    }, LOCKED_WRITE_TX);
  }

  async deleteFile(identifier: string, filename: string, _cascade: boolean, opts: DeleteFileOptions = {}): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const seen = await tx.item.findUnique({ where: { identifier }, select: { id: true } });
      if (!seen) return false;
      // Same race-free item_size accounting as putFileRevision: hold the item-row lock across
      // the delete + recompute so a concurrent writer cannot clobber the total (CONTRACT §6.1).
      await lockItemRow(tx, seen.id);
      // Read again under the lock: whose it is decides whether this delete may go ahead.
      const item = await tx.item.findUnique({ where: { id: seen.id } });
      if (!item) return false; // deleted while we waited for the lock
      if (opts.onlyIfOwnedBy !== undefined && (item.createdById ?? null) !== (opts.onlyIfOwnedBy ?? null)) {
        throw new ItemNotOwnedError();
      }
      const staffRecord = opts.editor && !editsOwnItem(item, opts.editor) ? staffDeleteRecord(filename, opts.editor) : undefined;
      // WRITE FREEZE (#6): a delete on a darkened item is a mutation — refuse it under the lock so it
      // cannot race a moderation uphold. The moderator REVERT is the only path allowed to mutate one.
      await assertNotDarkenedLocked(tx, item.id);
      const file = await tx.itemFile.findUnique({
        where: { itemId_filename: { itemId: item.id, filename } },
      });
      if (!file) return false;
      // Drop the current pointer before deleting so the self-referential FK
      // (item_file.current_revision_id → file_revision) is never left dangling; revisions
      // cascade with the file. `cascade` (x-archive-cascade-delete) is accepted + ignored,
      // matching the in-memory repo (derivative cascade semantics are a later milestone).
      await tx.itemFile.update({ where: { id: file.id }, data: { currentRevisionId: null } });
      await tx.itemFile.delete({ where: { id: file.id } });
      await recomputeItemSize(tx, item.id);
      await reguessMediatype(tx, item.id);
      // Reconcile the owner's committed-storage cache so freed bytes stop counting against their
      // quota (addendum §SESSION-04). Same item-row → quota-row lock order as putFileRevision: the
      // UPDATE takes the quota row lock, and its Σ itemSize subquery (evaluated after the lock is
      // granted) sees this delete's just-recomputed item_size plus every committed revision. A
      // no-op when the item has no owner or the owner has no quota row yet.
      if (item.createdById != null) await reconcileOwnerStorage(tx, item.createdById);
      if (staffRecord) {
        await tx.auditLog.create({
          data: { actor: staffRecord.actor, action: staffRecord.action, target: identifier, detail: staffRecord.detail as never },
        });
      }
      return true;
    }, LOCKED_WRITE_TX);
  }

  async reserveStorage(req: StorageReservationRequest): Promise<StorageReservation> {
    // Unlimited storage ⇒ nothing to reserve; the per-file cap still bounds the stream so an
    // oversized single upload is aborted mid-stream rather than buffered whole (§SESSION-04).
    if (isUnlimited(req.cap)) {
      return { ok: true, charge: 0n, streamCap: streamByteCap(req.maxUploadBytes, null) };
    }
    return this.prisma.$transaction(async (tx) => {
      const q = await lockQuotaRow(tx, req.userId);
      const committed = q.storageBytes; // cache == committed truth (maintained on every seal/delete)
      const reserved = q.reservedBytes;

      let charge: bigint;
      let maxByStorage: bigint;
      if (req.declaredSize !== null) {
        // Known length: reserve the declared growth. The authoritative re-check at commit uses the
        // ACTUAL sealed size, so a client that under-declares cannot gain headroom here.
        charge = storageChargeBytes(req.currentRevisionSize, req.declaredSize);
        if (
          !fitsStorageQuota({ cap: req.cap, committedBytes: committed, reservedBytes: reserved, charge })
        ) {
          return { ok: false, charge: 0n, streamCap: null };
        }
        maxByStorage = req.currentRevisionSize + charge; // = max(currentSize, declaredSize)
      } else {
        // Unknown length (chunked): reserve ALL remaining headroom so concurrent unknown-length
        // uploads cannot jointly exceed the cap, and cap the stream at currentSize + headroom.
        const head = storageHeadroom(req.cap, committed, reserved) ?? 0n;
        if (head === 0n && req.currentRevisionSize === 0n) {
          return { ok: false, charge: 0n, streamCap: null };
        }
        charge = head;
        maxByStorage = req.currentRevisionSize + head;
      }

      if (charge > 0n) {
        await tx.quota.update({
          where: { userId: req.userId },
          data: { reservedBytes: reserved + charge },
        });
      }
      return { ok: true, charge, streamCap: streamByteCap(req.maxUploadBytes, maxByStorage) };
    }, LOCKED_WRITE_TX);
  }

  async releaseStorageReservation(userId: string, charge: bigint): Promise<void> {
    if (charge <= 0n) return;
    // Single ATOMIC statement (review #2): a read-then-write of `reservedBytes` is a lost-update
    // race — two concurrent releases both read 100, write 60 and 40, orphaning 40 reserved bytes
    // that then permanently deny the owner (self-DoS). `SET reservedBytes = GREATEST(0, reservedBytes
    // - charge)` decrements under the row lock the UPDATE itself takes, so concurrent releases
    // compose exactly, and GREATEST clamps at 0 so a double release never drives it negative. A
    // no-op when the owner has no quota row.
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE "items"."quota"
         SET "reservedBytes" = GREATEST(0::bigint, "reservedBytes" - ${charge}::bigint),
             "updatedAt" = now()
       WHERE "userId" = ${userId}
    `);
  }

  async getUserStorage(userId: string): Promise<UserStorageUsage> {
    const q = await this.prisma.quota.findUnique({
      where: { userId },
      select: { storageBytes: true, reservedBytes: true },
    });
    return {
      committedBytes: q?.storageBytes ?? 0n,
      reservedBytes: q?.reservedBytes ?? 0n,
    };
  }

  async isBlobReferenced(sha256: string): Promise<boolean> {
    // Any file_revision pointing at this content address keeps the blob live (review #4). Backed by
    // the `file_revision(payloadSha256)` index. `findFirst` short-circuits on the first match.
    const hit = await this.prisma.fileRevision.findFirst({
      where: { payloadSha256: sha256 },
      select: { id: true },
    });
    return hit !== null;
  }

  /** Load a full StoredItem (item + metadata map + logical files + revisions). */
  private async load(
    db: PrismaClient | Prisma.TransactionClient,
    identifier: string,
    onlyFiles?: readonly string[],
    currentOnly = false,
  ): Promise<StoredItem | null> {
    const item = await db.item.findUnique({
      where: { identifier },
      include: {
        // Uploader display identity for `/metadata`'s `uploader` field (null when no creator).
        createdBy: { select: { name: true, username: true } },
        metadata: { select: { key: true, value: true, idx: true } },
      },
    });
    if (!item) return null;

    const metadata: MetadataMap = fieldsToMap(
      item.metadata.map((m) => ({ key: m.key, value: m.value, idx: m.idx })),
    );

    // The files and their revisions in two plain queries: Prisma's nested include of an item of
    // 31,000 files took 5 s, these 1.7 s (0.7 s without the older revisions).
    const onlyNames = onlyFiles ? Prisma.sql`AND f.filename = ANY(${[...onlyFiles]}::text[])` : Prisma.empty;
    const fileRows = await db.$queryRaw<(FileRow & Partial<RevisionRow>)[]>(Prisma.sql`
      SELECT f.id AS "fileId", f.filename, f."downloadCount", ${REVISION_COLUMNS}
      FROM items.item_file f
      LEFT JOIN items.file_revision r ON r.id = f."currentRevisionId"
      WHERE f."itemId" = ${item.id} ${onlyNames}
      ORDER BY f.id`);
    // With currentOnly, only the revisions the current derivatives were made from, found by key
    // (their ids are in the rows above), never by a subquery the planner can get wrong.
    const madeFrom = currentOnly
      ? [...new Set(fileRows.flatMap((f) => (f.derivedFromId ? [f.derivedFromId] : [])))]
      : [];
    const revisionRows =
      currentOnly && madeFrom.length === 0
        ? []
        : await db.$queryRaw<(RevisionRow & { fileId: string })[]>(Prisma.sql`
      SELECT r."fileId", ${REVISION_COLUMNS}
      FROM items.file_revision r JOIN items.item_file f ON f.id = r."fileId"
      WHERE f."itemId" = ${item.id}
      ${currentOnly
        ? Prisma.sql`AND r.id = ANY(${madeFrom}::text[])`
        : onlyFiles
          ? Prisma.sql`AND f.id = ANY(${fileRows.map((f) => f.fileId)}::text[])`
          : Prisma.empty}
      ORDER BY r."fileId", r.revision ASC`);
    const revisionsOf = new Map<string, StoredRevision[]>();
    for (const r of revisionRows) {
      const list = revisionsOf.get(r.fileId);
      if (list) list.push(toStoredRevision(r));
      else revisionsOf.set(r.fileId, [toStoredRevision(r)]);
    }

    const files = new Map<string, StoredFile>();
    for (const f of fileRows) {
      const stored: StoredFile = {
        filename: f.filename,
        revisions: revisionsOf.get(f.fileId) ?? [],
        downloadCount: f.downloadCount,
      };
      if (f.id != null) stored.currentRevision = toStoredRevision(f as RevisionRow);
      files.set(f.filename, stored);
    }

    return {
      identifier: item.identifier,
      mediatype: item.mediatype as StoredItem['mediatype'],
      ...(item.mediatypeGuessed ? { mediatypeGuessed: true } : {}),
      state: item.state as StoredItem['state'],
      visibility: item.visibility as StoredItem['visibility'],
      // Moderation darken marker (D27): surfaced so every read route can return 451 consistently.
      darkenedAt: item.darkenedAt,
      ...(item.createdById != null ? { createdById: item.createdById } : {}),
      ...(item.createdBy
        ? { createdBy: { name: item.createdBy.name, username: item.createdBy.username } }
        : {}),
      viewCount: item.viewCount,
      favoriteCount: item.favoriteCount,
      downloadCount: item.downloadCount,
      metadata,
      files,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }

  async incrementViewCount(identifier: string): Promise<number | null> {
    try {
      // Atomic column increment; RETURNING gives the new value in one round-trip.
      const updated = await this.prisma.item.update({
        where: { identifier },
        data: { viewCount: { increment: 1 } },
        select: { viewCount: true },
      });
      return updated.viewCount;
    } catch (err) {
      // P2025 = record not found (the item vanished between the route's existence check and here).
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') return null;
      throw err;
    }
  }

  async recordDownload(identifier: string, filename: string): Promise<void> {
    // Resolve the item id, then bump both denormalized counters and append the event row in one
    // transaction. Called fire-and-forget by the download route, so a failure here never reaches the
    // byte serve; still, keep the three writes atomic so a counter never drifts from the event log.
    const item = await this.prisma.item.findUnique({
      where: { identifier },
      select: { id: true },
    });
    if (!item) return;
    await this.prisma.$transaction([
      this.prisma.itemFile.updateMany({
        where: { itemId: item.id, filename },
        data: { downloadCount: { increment: 1 } },
      }),
      this.prisma.item.update({
        where: { id: item.id },
        data: { downloadCount: { increment: 1 } },
      }),
      this.prisma.downloadEvent.create({ data: { itemId: item.id, filename } }),
    ]);
  }

  async getCollectionStats(identifier: string): Promise<CollectionStats> {
    // ONE SQL aggregate over the ENTIRE sub-collection subtree rooted at `identifier`, not just its
    // direct members (CONTRACT §6.1). Collections ARE items (mediatype='collection'); membership is a
    // multivalued `collection` metadata row naming the parent's identifier. A parent collection must
    // therefore report the content of its sub-collections too (e.g. `audio` → its `netlabels`
    // sub-collection → the netlabel items), not just members pointing directly at it.
    //
    // The `subtree` WITH RECURSIVE CTE walks the collection graph: the SEED (anchor) is the root
    // `identifier` — but ONLY when it is itself an EXISTING, PUBLIC+ACTIVE, NON-DARKENED collection.
    // A darkened root (moderation 451), a private/draft root, a non-collection id, or an absent id all
    // yield an EMPTY anchor ⇒ empty subtree ⇒ empty members ⇒ all-zero aggregate — the same shape an
    // unknown identifier gets, so a darkened collection never surfaces its (or its subtree's) stats via
    // the About tab (#5). Each recursive step finds the working set's MEMBER items that are themselves
    // PUBLIC+ACTIVE+non-darkened collections (child collections) and adds their identifiers. It uses
    // UNION (NOT UNION ALL) so an identifier already in the working set is not re-emitted — that is the
    // cycle guard: collections can reference each other in cycles (a↔b), and UNION's dedup terminates
    // the recursion in finite time. Only PUBLIC+ACTIVE child collections are traversed, so a private
    // sub-collection is never entered.
    //
    // `members` is then every CONTENT item (mediatype <> 'collection') that is PUBLIC+ACTIVE and whose
    // `collection` metadata names ANY identifier in the subtree. The `FROM item WHERE EXISTS(...)`
    // shape yields each item row at most ONCE, so an item reachable via two sub-collections (a
    // diamond) is counted a single time — DISTINCT by item id. Only public+active content is summed,
    // so the public About tab never leaks private/darkened items' bytes or file counts. `identifier`
    // is the sole bind parameter (no injection).
    const rows = await this.prisma.$queryRaw<
      { item_count: bigint; file_count: bigint; storage_size: bigint }[]
    >(Prisma.sql`
      WITH RECURSIVE subtree(identifier) AS (
        SELECT root."identifier"
        FROM "items"."item" root
        WHERE root."identifier" = ${identifier}
          AND root."mediatype"::text = 'collection'
          AND root."visibility" = 'public'
          AND root."state" = 'active'
          AND root."darkenedAt" IS NULL
        UNION
        SELECT child."identifier"
        FROM subtree s
        JOIN "items"."metadata_field" m
          ON m."key" = 'collection' AND m."value" = s."identifier"
        JOIN "items"."item" child
          ON child."id" = m."itemId"
         AND child."mediatype"::text = 'collection'
         AND child."visibility" = 'public'
         AND child."state" = 'active'
         AND child."darkenedAt" IS NULL
      ),
      members AS (
        SELECT i."id", i."itemSize"
        FROM "items"."item" i
        WHERE i."visibility" = 'public'
          AND i."state" = 'active'
          AND i."darkenedAt" IS NULL
          AND i."mediatype"::text <> 'collection'
          AND EXISTS (
            SELECT 1
            FROM "items"."metadata_field" m
            JOIN subtree s ON s."identifier" = m."value"
            WHERE m."itemId" = i."id" AND m."key" = 'collection'
          )
      )
      SELECT
        (SELECT count(*) FROM members)::bigint AS item_count,
        (SELECT COALESCE(sum("itemSize"), 0) FROM members)::bigint AS storage_size,
        (SELECT count(*)
           FROM "items"."item_file" f
           JOIN members mm ON mm."id" = f."itemId"
           JOIN "items"."file_revision" r ON r."id" = f."currentRevisionId"
           WHERE r."state" = 'complete')::bigint AS file_count
    `);
    const row = rows[0];
    return {
      item_count: Number(row?.item_count ?? 0n),
      file_count: Number(row?.file_count ?? 0n),
      // Byte total stays a bigint until the edge, then serializes as a decimal string (CONTRACT §1,
      // STATS-07) — never routed through Number, which would lose precision past 2^53.
      storage_size: (row?.storage_size ?? 0n).toString(),
    };
  }

  // --- Derive tasks (CONTRACT §6/§8, D24) ----------------------------------

  async createDeriveTask(input: CreateDeriveTaskInput): Promise<StoredDeriveTask> {
    const item = await this.prisma.item.findUnique({
      where: { identifier: input.identifier },
      select: { id: true },
    });
    if (!item) throw new Error(`item not found: ${input.identifier}`);
    const row = await this.prisma.deriveTask.create({
      data: {
        itemId: item.id,
        cmd: input.cmd,
        module: input.module,
        moduleVersion: input.moduleVersion,
        inputRevision: input.inputRevision ?? null,
        status: 'queued',
        priority: input.priority ?? 0,
        resourceClass: input.resourceClass ?? 'cpu',
      },
    });
    return toStoredDeriveTask(row);
  }

  async claimDeriveTask(
    taskId: bigint,
    opts: ClaimDeriveTaskOptions,
  ): Promise<StoredDeriveTask | null> {
    const now = opts.now ?? Date.now();
    // Atomic compare-and-set: the `status: 'queued'` predicate makes the flip a single-row CAS, so
    // of two racing workers exactly one UPDATE matches (count 1) and the other matches nothing
    // (count 0). No explicit row lock is needed — the conditional UPDATE is itself atomic.
    const res = await this.prisma.deriveTask.updateMany({
      where: { taskId, status: 'queued' },
      data: {
        status: 'running',
        attempts: { increment: 1 },
        fencingToken: opts.fencingToken,
        leaseExpires: new Date(now + opts.leaseMs),
        startedAt: new Date(now),
      },
    });
    if (res.count !== 1) return null;
    const row = await this.prisma.deriveTask.findUnique({ where: { taskId } });
    return row ? toStoredDeriveTask(row) : null;
  }

  async completeDeriveTask(taskId: bigint, opts?: { fencingToken?: bigint }): Promise<void> {
    await this.prisma.deriveTask.updateMany({
      where: {
        taskId,
        ...(opts?.fencingToken !== undefined ? { fencingToken: opts.fencingToken } : {}),
      },
      data: { status: 'completed', finishedAt: new Date(), error: null },
    });
  }

  async failDeriveTask(
    taskId: bigint,
    error: string,
    opts?: { fencingToken?: bigint },
  ): Promise<void> {
    await this.prisma.deriveTask.updateMany({
      where: {
        taskId,
        ...(opts?.fencingToken !== undefined ? { fencingToken: opts.fencingToken } : {}),
      },
      data: { status: 'failed', finishedAt: new Date(), error: error.slice(0, 2000) },
    });
  }
}

/** Row → {@link StoredDeriveTask}. The `status` column is the Prisma DeriveStatus enum (same string
 *  values as core's `DeriveStatus`), so the cast is a no-op narrowing. */
function toStoredDeriveTask(row: {
  id: string;
  taskId: bigint;
  itemId: string;
  cmd: string;
  module: string;
  moduleVersion: string;
  inputRevision: string | null;
  status: string;
  attempts: number;
  priority: number;
  resourceClass: string;
  fencingToken: bigint | null;
  leaseExpires: Date | null;
  submittime: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  error: string | null;
}): StoredDeriveTask {
  return {
    id: row.id,
    taskId: row.taskId,
    itemId: row.itemId,
    cmd: row.cmd,
    module: row.module,
    moduleVersion: row.moduleVersion,
    inputRevision: row.inputRevision,
    status: row.status as StoredDeriveTask['status'],
    attempts: row.attempts,
    priority: row.priority,
    resourceClass: row.resourceClass,
    fencingToken: row.fencingToken,
    leaseExpires: row.leaseExpires,
    submittime: row.submittime,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    error: row.error,
  };
}

function pickMediatype(value: string | undefined): string | undefined {
  if (value && MEDIATYPES.has(value)) return value;
  return undefined;
}

/**
 * SQL fragment restricting a `doc`-CTE scan (alias `i`) to members of `collection` — items with
 * a `collection` metadata row whose value equals the id (membership is metadata, not a table;
 * CONTRACT §6.1). `Prisma.empty` when no collection filter is set, so the surrounding WHERE is
 * unchanged. Mirrors how `mediatype` is filtered, as an `EXISTS` over `metadata_field` (the
 * `(key,value)` index backs it) since `collection` is multivalued.
 */
/** Longest the value counts of one search may take before they are abandoned. */
const FACET_TIMEOUT_MS = 3000;

/** Postgres 57014 (query_canceled), however Prisma wraps it. */
export function isStatementTimeout(err: unknown): boolean {
  const text = `${(err as { code?: string })?.code ?? ''} ${(err as Error)?.message ?? ''}`;
  return /57014|statement timeout|canceling statement/i.test(text);
}

/** The characters trimmed around a field value before comparing — the same set as `trimField`. */
const FIELD_TRIM = ' \t\n\r\f\v';

/**
 * A stored value with case and surrounding white space removed, written out literally (no bound
 * parameter) so the database can use the index built on this exact expression — migration
 * 20261117150000_metadata_search_indexes. Keep the two identical.
 */
const FIELD_NORM_SQL = Prisma.raw(`lower(btrim(mf."value", E' \\t\\n\\r\\f\\013'))`);

function metaFilterSql(filters: MetaFilters): Prisma.Sql {
  const parts: Prisma.Sql[] = [];
  // One correlated EXISTS per requested id, ANDed — an item must be a member of EVERY collection.
  for (const c of filters.collection ?? []) {
    parts.push(Prisma.sql`AND EXISTS (
        SELECT 1 FROM "items"."metadata_field" mc
        WHERE mc."itemId" = i."id" AND mc."key" = 'collection' AND mc."value" = ${c}
      )`);
  }
  // `subject:"x"` / `creator:"x"` / `language:x`: a value for that key equal ignoring case.
  // A topic is also found inside a value that carries several (`a; b;`, see subjectParts); the
  // whole value still matches as before.
  for (const f of filters.fields ?? []) {
    const want = Prisma.sql`lower(btrim(${f.value}, ${FIELD_TRIM}))`;
    const part =
      f.key === 'subject'
        ? Prisma.sql`OR (strpos(mf."value", ';') > 0 AND EXISTS (
            SELECT 1 FROM unnest(string_to_array(mf."value", ';')) AS sp(v)
            WHERE lower(btrim(sp.v, ${FIELD_TRIM})) = ${want}))`
        : Prisma.empty;
    parts.push(Prisma.sql`AND EXISTS (
        SELECT 1 FROM "items"."metadata_field" mf
        WHERE mf."itemId" = i."id" AND mf."key" = ${f.key}
          AND (${FIELD_NORM_SQL} = ${want} ${part})
      )`);
  }
  if (filters.year !== undefined) parts.push(Prisma.sql`AND ${yearMatchSql(filters.year)}`);
  return parts.length === 0 ? Prisma.empty : Prisma.join(parts, ' ');
}

/**
 * The derived-year rule of `facetFieldsFromMetadata`, in SQL: the first 4-digit run of the FIRST
 * `year` value, else of the first `date`, else of the first `publicdate`, each only when it is a
 * plausible year. (A source whose first value has no usable year falls through to the next.)
 */
function yearMatchSql(year: number): Prisma.Sql {
  return Prisma.sql`${yearExprSql()} = ${String(year)}`;
}

/** The derived year of item `i` as 4-digit text, or NULL (see {@link yearMatchSql}). */
function yearExprSql(): Prisma.Sql {
  const first = (key: string) => Prisma.sql`(
    SELECT substring(my."value" from '[0-9]{4}') FROM "items"."metadata_field" my
    WHERE my."itemId" = i."id" AND my."key" = ${key} ORDER BY my."idx" ASC LIMIT 1)`;
  const ok = (v: Prisma.Sql) => Prisma.sql`(CASE WHEN ${v} >= '1000' THEN ${v} END)`;
  return Prisma.sql`COALESCE(${ok(first('year'))}, ${ok(first('date'))}, ${ok(first('publicdate'))})`;
}

/** The collection part of {@link metaFilterSql} for the ORM browse paths; field and year clauses
 *  are never applied here (see {@link needsSqlFilter}). */
function metaFilterWhere(filters: MetaFilters): Prisma.ItemWhereInput[] {
  return (filters.collection ?? []).map((c) => ({
    metadata: { some: { key: 'collection', value: c } },
  }));
}

/** True when the query carries a clause only {@link metaFilterSql} implements. */
function needsSqlFilter(filters: MetaFilters): boolean {
  return filters.year !== undefined || (filters.fields?.length ?? 0) > 0;
}

/**
 * WRITE FREEZE (#6): assert the item is NOT darkened, read UNDER the item-row lock the caller already
 * holds (call `lockItemRow` first). A non-null `darkenedAt` means a moderation uphold darkened the
 * item; any mutation (file seal, delete, metadata/visibility merge) must then be refused. Because the
 * read happens under the FOR UPDATE lock — the SAME row lock the web moderation tx takes before it
 * sets `darkenedAt` — an upload that began before an uphold either (a) already committed before the
 * uphold could take the lock, or (b) blocks here, then re-reads the now-set marker and throws. Throws
 * ItemDarkenedError, which the ias3 route maps to an S3-XML 451 and the native route to the 451
 * tombstone. The moderator REVERT path (web lib/moderation) writes `darkenedAt` directly and never
 * calls this, so it remains the sole mutation allowed on a darkened item.
 */
async function assertNotDarkenedLocked(tx: Prisma.TransactionClient, itemId: string): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ darkenedAt: Date | null }>>(
    Prisma.sql`SELECT "darkenedAt" FROM "items"."item" WHERE "id" = ${itemId}`,
  );
  if (rows[0]?.darkenedAt != null) throw new ItemDarkenedError();
}

/**
 * The lock on one stored content, by its address. Recording a file that points at it takes it
 * `shared`; removing the content takes it `exclusive`. Held to the end of the transaction.
 */
export async function lockContent(tx: Prisma.TransactionClient, sha256: string, mode: 'shared' | 'exclusive'): Promise<void> {
  const key = `content:${sha256}`;
  if (mode === 'shared') await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`;
  else await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

/**
 * The lock on "who is in collection X". Adding an item to a collection takes it shared; deleting
 * the collection takes it exclusive before counting its members, so an item cannot join a
 * collection in the moment it is being deleted and be left pointing at it.
 * Taken after any item-row lock, in sorted order.
 */
export async function lockCollectionMembers(
  tx: Prisma.TransactionClient,
  collections: Iterable<string>,
  mode: 'shared' | 'exclusive',
): Promise<void> {
  for (const c of [...new Set([...collections].map((v) => v.trim()).filter(Boolean))].sort()) {
    const key = `collection-members:${c}`;
    if (mode === 'shared') await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`;
    else await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  }
}

/**
 * Limits for a transaction that writes an item's files or an account's storage total. Such a
 * transaction waits for the item's (or the account's) row lock behind every other upload to it, and
 * that wait counts against Prisma's limit, which is 5 s unless set: rclone sending 4 or more files
 * into one item at once could be refused for waiting its turn, though nothing was wrong.
 */
export const LOCKED_WRITE_TX = { maxWait: 10_000, timeout: 60_000 } as const;

/** Take the item row's update lock (`SELECT … FOR UPDATE`) to serialize item_size accounting. */
export async function lockItemRow(tx: Prisma.TransactionClient, itemId: string): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT 1 FROM "items"."item" WHERE "id" = ${itemId} FOR UPDATE`);
}

/**
 * Get-or-create the user's `items.quota` row AND take its row lock, in one atomic statement
 * (addendum §SESSION-04). `INSERT … ON CONFLICT (userId) DO UPDATE` always resolves to a row the
 * transaction holds exclusively: the INSERT path inserts+locks the new row; the DO UPDATE path
 * takes a FOR UPDATE-equivalent lock on the existing row (and two racing inserts for a brand-new
 * user serialize on the unique constraint, the loser falling into DO UPDATE). So every storage
 * mutation for a user is serialized behind this single row — the backbone of the concurrency
 * guarantee. The DO UPDATE only touches `updatedAt`, never the byte counters.
 */
export async function lockQuotaRow(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<{ storageBytes: bigint; reservedBytes: bigint }> {
  const rows = await tx.$queryRaw<{ storageBytes: bigint; reservedBytes: bigint }[]>(Prisma.sql`
    INSERT INTO "items"."quota" ("id", "userId", "storageBytes", "reservedBytes", "monthlyUsage", "updatedAt")
    VALUES (${randomUUID()}, ${userId}, 0, 0, 0, now())
    ON CONFLICT ("userId") DO UPDATE SET "updatedAt" = now()
    RETURNING "storageBytes", "reservedBytes"
  `);
  return rows[0]!;
}

/** Owner's COMMITTED logical storage = Σ itemSize over their items (CONTRACT §6.1). The authoritative
 *  truth the commit-time quota check compares against; cast via `::text` so a sum beyond int64 never
 *  overflows. Backed by the `item(createdById)` index. */
export async function ownerCommittedStorage(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<bigint> {
  const rows = await tx.$queryRaw<{ total: string }[]>(Prisma.sql`
    SELECT COALESCE(SUM("itemSize"), 0)::text AS total
    FROM "items"."item"
    WHERE "createdById" = ${userId}
  `);
  return BigInt(rows[0]?.total ?? '0');
}

/**
 * Recompute + store the owner's committed-storage cache (`quota.storageBytes = Σ itemSize`).
 *
 * Review #3 — the SUM must be a snapshot taken AFTER the quota-row lock is granted, otherwise a
 * single `UPDATE … SET storageBytes = (SELECT SUM …)` can write a STALE (too-low) total: under READ
 * COMMITTED the subquery is evaluated against the snapshot taken at the UPDATE statement's start,
 * which may predate a concurrent `putFileRevision` that grew an item and committed while this UPDATE
 * waited on the row lock — clobbering the correct cache that `reserveStorage` then trusts to admit.
 * So we take the lock in a SEPARATE statement first; by the time the second statement starts, any
 * concurrent writer on this owner has committed, and that statement's fresh READ COMMITTED snapshot
 * sees it. Lock order is unchanged (caller holds the item-row lock; this takes the quota-row lock →
 * item → quota, no cycle). No-op when the owner has no quota row yet (nothing was ever charged).
 */
async function reconcileOwnerStorage(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  const locked = await tx.$queryRaw<{ one: number }[]>(Prisma.sql`
    SELECT 1 AS one FROM "items"."quota" WHERE "userId" = ${userId} FOR UPDATE
  `);
  if (locked.length === 0) return;
  await tx.$executeRaw(Prisma.sql`
    UPDATE "items"."quota"
    SET "storageBytes" = COALESCE(
          (SELECT SUM("itemSize") FROM "items"."item" WHERE "createdById" = ${userId}), 0),
        "updatedAt" = now()
    WHERE "userId" = ${userId}
  `);
}

/**
 * For an item whose mediatype nobody chose: work it out again from its own current files (what the
 * archive made from them is left out). Called under the item-row lock, after the files changed.
 */
async function reguessMediatype(tx: Prisma.TransactionClient, itemId: string): Promise<void> {
  const item = await tx.item.findUnique({ where: { id: itemId }, select: { mediatype: true, mediatypeGuessed: true } });
  if (!item?.mediatypeGuessed || item.mediatype === 'collection') return;
  // The guess needs only bytes per file extension, so the database sums them: a few rows, not every
  // file of the item, which this runs for on each upload while the item is locked (an item of
  // 13,000 files made uploads queue past the transaction's limit). `key` is what kindOfFileName
  // looks at: the extension of the name's last part (none for ".x" or no dot), or "warc.gz"; it is
  // lower-cased here, by JavaScript's rule, not the database's (which follows its locale).
  // Bookkeeping files are left out, as guessMediatype leaves them out.
  const rows = await tx.$queryRaw<{ key: string | null; bytes: string }[]>(Prisma.sql`
    SELECT CASE WHEN right(b.base, 8) ILIKE '.warc.gz' THEN 'warc.gz'
                WHEN strpos(substr(b.base, 2), '.') > 0 THEN reverse(split_part(reverse(b.base), '.', 1))
           END AS key,
           SUM(r."size")::text AS bytes
      FROM "items"."item_file" f
      JOIN "items"."file_revision" r ON r."id" = f."currentRevisionId"
      -- No regular expressions: over 13,000 names they took half a second, string functions a tenth.
      CROSS JOIN LATERAL (SELECT reverse(split_part(reverse(f."filename"), '/', 1)) AS base) b
     WHERE f."itemId" = ${itemId}
       AND r."state" = 'complete' AND r."source" = 'original'
       AND f."filename" NOT LIKE '%\\_meta.xml' AND f."filename" NOT LIKE '%\\_files.xml'
     GROUP BY 1
  `);
  const guess = guessMediatype(rows.map((r) => ({ name: r.key == null ? '' : `f.${r.key}`, size: BigInt(r.bytes) })));
  if (guess !== item.mediatype) await tx.item.update({ where: { id: itemId }, data: { mediatype: guess } });
}

/** Recompute item_size = Σ sizes of current, complete revisions (CONTRACT §6.1). */
async function recomputeItemSize(tx: Prisma.TransactionClient, itemId: string): Promise<void> {
  // Summed by the database in one statement: reading every file into the API on each upload made a
  // large item's uploads slower with each file it gained.
  await tx.$executeRaw(Prisma.sql`
    UPDATE "items"."item"
       SET "updatedAt" = now(),
           "itemSize" = (SELECT COALESCE(SUM(r."size"), 0)
                           FROM "items"."item_file" f
                           JOIN "items"."file_revision" r ON r."id" = f."currentRevisionId"
                          WHERE f."itemId" = ${itemId} AND r."state" = 'complete')
     WHERE "id" = ${itemId}
  `);
}
