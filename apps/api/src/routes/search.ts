import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  FIELD_CLAUSE_KEYS,
  MAX_FACET_VALUES,
  MAX_FIELD_CLAUSES,
  VALUE_FACET_KEYS,
  type ValueFacetKey,
  type FieldClause,
  type SearchDoc,
  type SearchQuery,
  type SearchSort,
  type SortField,
} from '../repo/types.js';

/**
 * IA Metadata/Scrape search (CONTRACT §6, matrix §5). `GET /advancedsearch.php` on `{host}`,
 * returning IA's Solr-shaped JSON `{ responseHeader, response: { numFound, start, docs } }`.
 * The UI's `fetchSearch` reads `response.numFound` and `response.docs[]` =
 * `{ identifier, title, mediatype, downloads? }`.
 *
 * `q` is parsed minimally (CONTRACT §6, v1): `*:*` = all, `mediatype:<x>`, and a free-text
 * term matched case-insensitively (contains) against identifier + title. `rows` (default 50)
 * is honored; numFound is the total authz-filtered match count. Anonymous callers see only
 * `visibility=public` + `state=active` items — authz is applied in the repo BEFORE the rows
 * limit (CONTRACT §6/§4, D16′). Auth-scoped visibility (private/unlisted for signed callers)
 * is deferred; v1 search is anonymous-only.
 */
export function registerSearchRoutes(app: FastifyInstance): void {
  app.get('/advancedsearch.php', searchHandler);
}

/** Longest `q` that is parsed (anonymous callers choose its length). */
export const MAX_QUERY_CHARS = 4000;
const DEFAULT_ROWS = 50;
const MAX_ROWS = 1000;
// Cap the row offset so a hostile `start`/`page` can't force an unboundedly deep scan (DoS). Beyond
// this, advancedsearch returns an empty page (the scrape API is the right tool for deep pagination).
const MAX_START = 100_000;

async function searchHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const q = req.query as Record<string, unknown>;
  const rawQ = firstParam(q['q']) ?? '*:*';
  const parsed = parseQuery(rawQ);

  const rows = clampRows(firstParam(q['rows']));
  const query: SearchQuery = { rows };
  if (parsed.mediatype !== undefined) query.mediatype = parsed.mediatype;
  if (parsed.collection !== undefined) query.collection = parsed.collection;
  if (parsed.uploader !== undefined) query.uploader = parsed.uploader;
  if (parsed.fields !== undefined) query.fields = parsed.fields;
  if (parsed.year !== undefined) query.year = parsed.year;
  if (parsed.text !== undefined) query.text = parsed.text;
  const sort = parseSort(firstParam(q['sort']) ?? firstParam(q['sort[]']));
  if (sort) query.sort = sort;
  // Pagination (IA): `start` is a 0-based row offset; `page` is 1-based (start = (page-1)*rows).
  // `start` wins when both are present (Solr behaviour). numFound stays the full match count.
  const start = parseStart(firstParam(q['start']), firstParam(q['page']), rows);
  if (start > 0) query.start = start;
  // Field selection (IA/Solr `fl[]`/`fl`). When given, each returned doc carries ONLY the requested
  // fields (those we actually project); when absent, docs keep the default shape the UI consumes.
  // `fl` only ever RESTRICTS which already-public fields appear — it never widens disclosure.
  const fields = parseFields(q['fl[]'], q['fl']);
  // The short plain-text description is read only when asked for by name.
  if (fields?.includes('description')) query.withDescription = true;

  // Facet counts are opt-in (`facet=true`) so an ordinary query pays nothing for the extra GROUP BY.
  // Emitted in Solr's `facet_counts.facet_fields` shape ([value, count, value, count, …]) for
  // `mediatype`, the one field the search rail facets on (CONTRACT §6).
  const wantFacets = isTruthy(firstParam(q['facet']));
  // Solr's `facet.field` (repeatable) asks for value counts of more fields; `facet.limit` caps the
  // values per field. Without it only the media type counts are returned, as before.
  const valueKeys = wantFacets ? parseFacetFields(q['facet.field'] ?? q['facet.field[]']) : [];
  const facetLimit = clampFacetLimit(firstParam(q['facet.limit']));
  const [result, facets, valueFacets] = await Promise.all([
    req.server.deps.repo.search(query),
    wantFacets ? req.server.deps.repo.searchFacets(query) : Promise.resolve(null),
    valueKeys.length > 0
      ? req.server.deps.repo.searchValueFacets(query, valueKeys, facetLimit)
      : Promise.resolve(null),
  ]);

  const params: Record<string, unknown> = { q: rawQ, rows: String(rows), start: String(start) };
  if (fields) params.fl = fields;
  const body: Record<string, unknown> = {
    responseHeader: {
      status: 0,
      QTime: 0,
      params,
    },
    response: {
      numFound: result.numFound,
      start,
      docs: result.docs.map((d) => (fields ? projectFields(d, fields) : defaultDoc(d))),
    },
  };
  if (facets) {
    body.facet_counts = {
      facet_fields: {
        mediatype: facets.flatMap((f) => [f.mediatype, f.count]),
        ...Object.fromEntries(
          Object.entries(valueFacets ?? {}).map(([k, v]) => [k, v.flatMap((f) => [f.value, f.count])]),
        ),
      },
    };
  }
  reply.status(200).send(body);
}

/** The requested `facet.field` values we can count, in the order asked, without repeats. */
function parseFacetFields(raw: unknown): ValueFacetKey[] {
  const list = (Array.isArray(raw) ? raw : [raw]).flatMap((v) => (typeof v === 'string' ? v.split(',') : []));
  const out: ValueFacetKey[] = [];
  for (const v of list) {
    const k = v.trim().toLowerCase() as ValueFacetKey;
    if ((VALUE_FACET_KEYS as readonly string[]).includes(k) && !out.includes(k)) out.push(k);
  }
  return out;
}

function clampFacetLimit(raw: string | undefined): number {
  const n = raw === undefined ? NaN : Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_FACET_VALUES) : 10;
}

/** Solr-style truthy query flag (`facet=true`/`1`). */
function isTruthy(v: string | undefined): boolean {
  return v === 'true' || v === '1';
}

interface ParsedQuery {
  mediatype?: string;
  collection?: string[];
  uploader?: string;
  fields?: FieldClause[];
  year?: number;
  text?: string;
}

/**
 * Parse the minimal subset of IA/Solr `q` the UI emits: clauses joined by ` AND `, each one
 * either `*:*` (all — contributes no filter), `mediatype:<x>`, `collection:<id>` (membership
 * filter — CONTRACT §6.1), or a free-text term (optionally wrapped in parens/quotes by the UI).
 * Free-text clauses are concatenated into one contains needle. Field filters and free text are
 * combinable (e.g. `collection:demo-library mediatype:image`). No field + no text ⇒ match all
 * (public+active).
 */
export function parseQuery(raw: string): ParsedQuery {
  // A query longer than any real one is answered with nothing instead of being parsed.
  if (raw.length > MAX_QUERY_CHARS) return { year: 0 };
  const clauses = splitAnd(raw);

  let mediatype: string | undefined;
  let uploader: string | undefined;
  const collections: string[] = [];
  const textParts: string[] = [];
  const fields: FieldClause[] = [];
  let year: number | undefined;

  for (const clause of clauses) {
    const inner = stripWrap(clause);
    if (inner === '' || inner === '*:*') continue;
    const mt = /^mediatype:(.+)$/i.exec(inner);
    if (mt) {
      mediatype = stripQuotes(mt[1]!.trim());
      continue;
    }
    // `uploader:<userId>` — the profile grid filter (the web resolves username→userId first).
    const up = /^uploader:(.+)$/i.exec(inner);
    if (up) {
      const id = stripQuotes(up[1]!.trim());
      if (id) uploader = id;
      continue;
    }
    const coll = /^collection:(.+)$/i.exec(inner);
    if (coll) {
      // Repeated `collection:` clauses AND together (membership in each) — don't let a later
      // clause silently drop an earlier constraint. Dedupe; a value seen twice is one filter.
      const id = stripQuotes(coll[1]!.trim());
      if (id && !collections.includes(id)) collections.push(id);
      continue;
    }
    // archive.org field queries: `subject:"x"`, `creator:"x"`, `language:x`, `year:1999`.
    const field = /^([a-z]+):(.+)$/i.exec(inner);
    const key = field?.[1]!.toLowerCase();
    if (field && (FIELD_CLAUSE_KEYS as readonly string[]).includes(key!)) {
      const value = stripQuotes(stripWrap(field[2]!.trim())).trim();
      if (value && !fields.some((f) => f.key === key && f.value.toLowerCase() === value.toLowerCase())) {
        fields.push({ key: key as FieldClause['key'], value });
      }
      continue;
    }
    if (field && key === 'year') {
      const y = stripQuotes(stripWrap(field[2]!.trim()));
      // A year that is not a plain 4-digit one can match nothing; 0 is never a derived year.
      year = /^[1-9][0-9]{3}$/.test(y) ? Number(y) : 0;
      continue;
    }
    textParts.push(stripQuotes(inner));
  }

  const parsed: ParsedQuery = {};
  if (mediatype) parsed.mediatype = mediatype;
  if (uploader) parsed.uploader = uploader;
  if (collections.length) parsed.collection = collections;
  // Too many field clauses: answer with nothing rather than run (or silently drop) them — each one
  // is a lookup per candidate item, and an anonymous caller chooses how many.
  if (fields.length > MAX_FIELD_CLAUSES) {
    fields.length = 0;
    year = 0;
  }
  if (fields.length) parsed.fields = fields;
  if (year !== undefined) parsed.year = year;
  const text = textParts.join(' ').trim();
  if (text) parsed.text = text;
  return parsed;
}

// IA sort aliases → the two fields we can actually order by. `publicdate`/`addeddate` both map
// to the item's creation time; `-week`, `titleSorter`, etc. are unknown ⇒ default order.
const SORT_ALIASES: Record<string, SortField> = {
  downloads: 'downloads',
  addeddate: 'addeddate',
  publicdate: 'addeddate',
  createdate: 'addeddate',
};

/**
 * Parse an IA `sort` value: `-field` (desc) / `+field` or `field` (asc), and the spaced form
 * `field asc|desc` (a `+` in the URL arrives as a space). Unknown fields yield `undefined` so the
 * repo keeps its default ordering rather than erroring.
 */
export function parseSort(raw: string | undefined): SearchSort | undefined {
  let s = raw?.trim();
  if (!s) return undefined;
  let dir: 'asc' | 'desc' = 'asc';
  const spaced = s.split(/[\s+]+/).filter(Boolean);
  if (spaced.length === 2 && (spaced[1] === 'asc' || spaced[1] === 'desc')) {
    dir = spaced[1] as 'asc' | 'desc';
    s = spaced[0]!;
  } else if (s.startsWith('-')) {
    dir = 'desc';
    s = s.slice(1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  }
  const field = SORT_ALIASES[s.toLowerCase()];
  return field ? { field, dir } : undefined;
}

/** Strip one wrapping layer of parentheses, e.g. `(dog cat)` → `dog cat`. */
/**
 * Split on ` AND ` outside quotes and parentheses, then open any clause that is itself a
 * parenthesised AND-list — so `(alice AND subject:"x") AND mediatype:texts` is three clauses.
 */
function splitAnd(raw: string, depthLeft = 4): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = false;
  let from = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw[i];
    if (c === '"') quote = !quote;
    else if (!quote && c === '(') depth += 1;
    else if (!quote && c === ')') depth = Math.max(0, depth - 1);
    else if (!quote && depth === 0 && /\s/.test(c!) && !(i > 0 && /\s/.test(raw[i - 1]!))) {
      // Only at the START of a run of spaces, so a long run is looked at once, not once per space.
      const m = /^\s+AND\s+/i.exec(raw.slice(i, i + 64));
      if (m) {
        parts.push(raw.slice(from, i));
        i += m[0].length - 1;
        from = i + 1;
      }
    }
  }
  parts.push(raw.slice(from));
  const out: string[] = [];
  for (const part of parts.map((s) => s.trim()).filter(Boolean)) {
    const inner = /^\((.*)\)$/s.exec(part)?.[1];
    const nested = inner !== undefined && depthLeft > 0 ? splitAnd(inner, depthLeft - 1) : [];
    // Only open the parentheses when they really enclosed an AND-list (balanced, several parts).
    if (nested.length > 1 && balanced(inner!)) out.push(...nested);
    else out.push(part);
  }
  return out;
}

function balanced(s: string): boolean {
  let depth = 0;
  let quote = false;
  for (const c of s) {
    if (c === '"') quote = !quote;
    else if (!quote && c === '(') depth += 1;
    else if (!quote && c === ')' && (depth -= 1) < 0) return false;
  }
  return depth === 0;
}

function stripWrap(s: string): string {
  const m = /^\((.*)\)$/s.exec(s.trim());
  return (m ? m[1]! : s).trim();
}

function stripQuotes(s: string): string {
  const m = /^"(.*)"$/s.exec(s) ?? /^'(.*)'$/s.exec(s);
  return m ? m[1]! : s;
}

function clampRows(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_ROWS;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_ROWS;
  return Math.min(n, MAX_ROWS);
}

/** Row offset (IA `start`) with `page` (1-based) fallback: `start` wins; else `(page-1)*rows`.
 *  Garbage/negative → 0. Capped at MAX_START so a huge offset can't trigger a deep DB scan. */
export function parseStart(rawStart: string | undefined, rawPage: string | undefined, rows: number): number {
  if (rawStart !== undefined) {
    const n = Number.parseInt(rawStart, 10);
    return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_START) : 0;
  }
  if (rawPage !== undefined) {
    const p = Number.parseInt(rawPage, 10);
    if (Number.isFinite(p) && p > 1) return Math.min((p - 1) * rows, MAX_START);
  }
  return 0;
}

function firstParam(v: unknown): string | undefined {
  if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : undefined;
  return typeof v === 'string' ? v : undefined;
}

/** The doc fields advancedsearch can actually project — the repo's real columns. A requested `fl`
 *  outside this set is silently dropped (archive.org returns only fields it knows), so `fl` can
 *  never surface anything the default doc doesn't already expose. */
const SELECTABLE_FIELDS = new Set([
  'identifier',
  'title',
  'mediatype',
  'downloads',
  'views',
  'favorites',
  // Archived timestamp (scalar ISO) for the profile list/compact "Archived" column.
  'addeddate',
  // Facetable fields (multivalued arrays, + the derived `year`) for the profile grid's client-side
  // Filters rail. Like every `fl` field these only RESTRICT disclosure — each is already part of the
  // public doc, so requesting them never widens what a search can surface.
  'subject',
  'creator',
  'collection',
  'language',
  'year',
  // Short PLAIN-TEXT summary of the item's description for result lists (never markup). Only
  // emitted when asked for here; the default doc does not carry it.
  'description',
]);

/**
 * Parse IA/Solr field selection from `fl[]` and/or `fl` (each repeatable, each comma-splittable),
 * into the ordered, deduped subset we can project. Returns `null` when no valid field is requested
 * (⇒ the default doc shape), so an absent or all-garbage `fl` leaves the existing UI response
 * untouched. Values outside {@link SELECTABLE_FIELDS} are ignored rather than erroring.
 */
export function parseFields(rawBracket: unknown, rawPlain: unknown): string[] | null {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...toStringList(rawBracket), ...toStringList(rawPlain)]) {
    for (const part of raw.split(',')) {
      const f = part.trim();
      if (f && SELECTABLE_FIELDS.has(f) && !seen.has(f)) {
        seen.add(f);
        out.push(f);
      }
    }
  }
  return out.length > 0 ? out : null;
}

/** Coerce a query param that may be a string, a repeated-param array, or absent into a string[]. */
function toStringList(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  return typeof v === 'string' ? [v] : [];
}

/** Copy a facet field onto a projected doc ONLY when the source doc carries it, so an item with no
 *  subjects (etc.) emits no empty key and the client hides the facet honestly. */
function addFacetField(doc: Record<string, unknown>, d: SearchDoc, field: string): void {
  switch (field) {
    case 'subject':
      if (d.subject) doc.subject = d.subject;
      break;
    case 'creator':
      if (d.creator) doc.creator = d.creator;
      break;
    case 'collection':
      if (d.collection) doc.collection = d.collection;
      break;
    case 'language':
      if (d.language) doc.language = d.language;
      break;
    case 'year':
      if (d.year !== undefined) doc.year = d.year;
      break;
  }
}

/** The default advancedsearch doc the search UI consumes (no `fl` given). */
function defaultDoc(d: SearchDoc): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    identifier: d.identifier,
    title: d.title,
    mediatype: d.mediatype,
    // Engagement counts for the profile grid + search UI (0 when stats are off).
    views: d.views,
    favorites: d.favorites,
  };
  if (d.downloads !== undefined) doc.downloads = d.downloads;
  // Archived timestamp (scalar) rides along when the repo projected it (profile paths); omitted on
  // the raw-SQL surfaces that leave it undefined.
  if (d.addeddate !== undefined) doc.addeddate = d.addeddate;
  // Facet fields ride along when present (absent ⇒ omitted), so a no-`fl` profile fetch still facets.
  for (const f of ['subject', 'creator', 'collection', 'language', 'year']) addFacetField(doc, d, f);
  return doc;
}

/** Project a repo `SearchDoc` down to the requested `fl` fields, preserving request order. */
function projectFields(d: SearchDoc, fields: string[]): Record<string, unknown> {
  const doc: Record<string, unknown> = {};
  for (const f of fields) {
    switch (f) {
      case 'identifier':
        doc.identifier = d.identifier;
        break;
      case 'title':
        doc.title = d.title;
        break;
      case 'mediatype':
        doc.mediatype = d.mediatype;
        break;
      case 'downloads':
        doc.downloads = d.downloads ?? 0;
        break;
      case 'description':
        if (d.description !== undefined) doc.description = d.description;
        break;
      case 'views':
        doc.views = d.views;
        break;
      case 'favorites':
        doc.favorites = d.favorites;
        break;
      case 'addeddate':
        // Scalar ISO timestamp — emitted only when the repo projected it (profile paths).
        if (d.addeddate !== undefined) doc.addeddate = d.addeddate;
        break;
      default:
        // subject/creator/collection/language/year — emitted only when the doc carries the value.
        addFacetField(doc, d, f);
        break;
    }
  }
  return doc;
}
