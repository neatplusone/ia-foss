/**
 * Administration → Items: what the address of the page asks for (filters, order, page), read
 * strictly, and written back as an address. Pure and free of imports, so the server page, the
 * browser parts of the page and the tests share it.
 *
 * Every value is checked against a fixed list or a fixed shape here. Anything else is left out
 * and named in `ignored`, so the page can say so instead of quietly showing something else.
 */
export const PAGE_SIZES = [50, 200] as const;

/** The kinds an item can be, with the names the site uses for them. */
export const KINDS = [
  { value: 'texts', label: 'Texts' },
  { value: 'movies', label: 'Video' },
  { value: 'audio', label: 'Audio' },
  { value: 'image', label: 'Images' },
  { value: 'software', label: 'Software' },
  { value: 'data', label: 'Data' },
  { value: 'web', label: 'Web' },
  { value: 'collection', label: 'Collections' },
] as const;
export type Kind = (typeof KINDS)[number]['value'];
/** A kind to show, or `-kind` to show everything except it (`-collection`: no collections). */
export type KindChoice = Kind | `-${Kind}`;
export const readKind = (v: string): KindChoice | '' => {
  const not = v.startsWith('-');
  const kind = among(KINDS, not ? v.slice(1) : v);
  return kind ? (not ? `-${kind}` : kind) : '';
};

export const VISIBILITIES = [
  { value: 'public', label: 'Public' },
  { value: 'unlisted', label: 'Unlisted' },
  { value: 'private', label: 'Private' },
] as const;
export type VisibilityChoice = (typeof VISIBILITIES)[number]['value'];

export const STATES = [
  { value: 'live', label: 'Available' },
  { value: 'unavailable', label: 'Unavailable (taken down)' },
  { value: 'draft', label: 'Draft (not published yet)' },
] as const;
export type StateChoice = (typeof STATES)[number]['value'];

/** The columns the list can be ordered by. Nothing else is ever put into a query. */
export const SORT_COLUMNS = ['title', 'uploader', 'kind', 'size', 'added'] as const;
export type SortColumn = (typeof SORT_COLUMNS)[number];
export type SortDir = 'asc' | 'desc';
export const DEFAULT_SORT: SortColumn = 'added';
/** The order a column starts in when its heading is first clicked. */
export const FIRST_DIR: Record<SortColumn, SortDir> = { title: 'asc', uploader: 'asc', kind: 'asc', size: 'desc', added: 'desc' };

export interface ItemFilter {
  /** An account id, `none` for items without an account, or empty for everyone. */
  uploader: string;
  q: string;
  kind: KindChoice | '';
  /** A collection's address (identifier), or empty. */
  collection: string;
  /** YYYY-MM-DD (UTC), or empty. Both days are included. */
  from: string;
  to: string;
  visibility: VisibilityChoice | '';
  state: StateChoice | '';
  /** Megabytes, or null. */
  min: number | null;
  max: number | null;
  sort: SortColumn;
  dir: SortDir;
  page: number;
  per: number;
}

export type RawParams = Record<string, string | string[] | undefined>;

const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? (v[0] ?? '') : (v ?? '')).trim();
const among = <T extends string>(list: ReadonlyArray<{ value: T }>, v: string): T | '' =>
  list.find((x) => x.value === v)?.value ?? '';

/** A real calendar day written YYYY-MM-DD, or empty. 2026-02-30 is not a day. */
export function readDay(v: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return '';
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1900 || y > 2999) return '';
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d ? v : '';
}

/** A size in megabytes: digits with at most three decimals, up to a million gigabytes. */
export function readMegabytes(v: string): number | null {
  if (!/^\d{1,10}(\.\d{1,3})?$/.test(v)) return null;
  const n = Number(v);
  return Number.isFinite(n) && n <= 1024 ** 3 ? n : null;
}

export const megabytesToBytes = (mb: number): bigint => BigInt(Math.round(mb * 1024 * 1024));

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * The page's address → the list asked for. `uploaderId` is the account already looked up from
 * `?uploader=` (an id, `none`, or empty). `ignored` names what was asked for but not understood.
 */
export function readFilter(sp: RawParams, uploaderId: string): { filter: ItemFilter; ignored: string[] } {
  const ignored: string[] = [];
  const take = <T,>(name: string, label: string, read: (v: string) => T, empty: T): T => {
    const raw = one(sp[name]);
    if (!raw) return empty;
    const v = read(raw);
    if (v === empty) ignored.push(label);
    return v;
  };
  const per = Number.parseInt(one(sp.per), 10);
  const sort = take<SortColumn | ''>('sort', 'the order', (v) => ((SORT_COLUMNS as readonly string[]).includes(v) ? (v as SortColumn) : ''), '') || DEFAULT_SORT;
  const dirRaw = one(sp.dir);
  const filter: ItemFilter = {
    uploader: uploaderId,
    q: one(sp.q).slice(0, 100),
    kind: take<KindChoice | ''>('kind', 'the kind', readKind, ''),
    collection: take('collection', 'the collection', (v) => (IDENTIFIER.test(v) ? v : ''), ''),
    from: take('from', 'the “added from” day', readDay, ''),
    to: take('to', 'the “added to” day', readDay, ''),
    visibility: take('vis', 'who can see it', (v) => among(VISIBILITIES, v), ''),
    state: take('state', 'the state', (v) => among(STATES, v), ''),
    min: take('min', 'the smallest size', readMegabytes, null),
    max: take('max', 'the largest size', readMegabytes, null),
    sort,
    dir: dirRaw === 'asc' || dirRaw === 'desc' ? dirRaw : FIRST_DIR[sort],
    page: Math.min(100_000, Math.max(0, Number.parseInt(one(sp.page) || '0', 10) || 0)),
    per: (PAGE_SIZES as readonly number[]).includes(per) ? per : PAGE_SIZES[0],
  };
  return { filter, ignored };
}

/** How many things narrow the list (the order and the page size do not). */
export function activeFilters(f: ItemFilter): number {
  return [f.uploader, f.q, f.kind, f.collection, f.from, f.to, f.visibility, f.state, f.min !== null, f.max !== null].filter(Boolean).length;
}

/** The address parts of a filter; what is at its ordinary value is left out. */
export function filterParams(f: ItemFilter): Record<string, string> {
  const out: Record<string, string> = {};
  if (f.q) out.q = f.q;
  if (f.kind) out.kind = f.kind;
  if (f.collection) out.collection = f.collection;
  if (f.uploader) out.uploader = f.uploader;
  if (f.from) out.from = f.from;
  if (f.to) out.to = f.to;
  if (f.visibility) out.vis = f.visibility;
  if (f.state) out.state = f.state;
  if (f.min !== null) out.min = String(f.min);
  if (f.max !== null) out.max = String(f.max);
  if (f.sort !== DEFAULT_SORT || f.dir !== FIRST_DIR[f.sort]) {
    out.sort = f.sort;
    out.dir = f.dir;
  }
  if (f.per !== PAGE_SIZES[0]) out.per = String(f.per);
  if (f.page > 0) out.page = String(f.page);
  return out;
}

/** The address of the list with some parts changed (`null` takes a part out). */
export function itemsHref(f: ItemFilter, over: Record<string, string | null> = {}): string {
  const all: Record<string, string | null> = { ...filterParams(f), ...over };
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(all)) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `/admin/items?${s}` : '/admin/items';
}

export interface SortLink {
  href: string;
  /** For `aria-sort`. */
  order: 'ascending' | 'descending' | 'none';
}

/** A heading's link: the other direction when the list is in this order already; page one again. */
export function sortLinks(f: ItemFilter): Record<SortColumn, SortLink> {
  const out = {} as Record<SortColumn, SortLink>;
  for (const col of SORT_COLUMNS) {
    const current = f.sort === col;
    const dir: SortDir = current ? (f.dir === 'asc' ? 'desc' : 'asc') : FIRST_DIR[col];
    const plain = col === DEFAULT_SORT && dir === FIRST_DIR[col];
    out[col] = {
      href: itemsHref(f, { sort: plain ? null : col, dir: plain ? null : dir, page: null }),
      order: current ? (f.dir === 'asc' ? 'ascending' : 'descending') : 'none',
    };
  }
  return out;
}
