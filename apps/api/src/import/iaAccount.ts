import {
  ARCHIVE_ORG_BASE,
  IaRateLimitedError,
  Pace,
  fetchArchiveOrgText,
  type FetchFn,
} from './iaImport.js';

/**
 * What one archive.org account uploaded — the list its profile page shows under "Uploads".
 *
 * archive.org's profile page (`archive.org/details/@name`) fills that tab from a public,
 * read-only search service that needs no login:
 *
 *   GET https://archive.org/services/search/beta/page_production/
 *         ?page_type=account_details&page_target=@name&page_elements=["uploads"]
 *         &hits_per_page=1000&page=N&sort=addeddate:desc&aggregations=false
 *         &fields=identifier,mediatype,item_size
 *
 * The answer carries `response.body.page_elements.uploads.hits = { total, returned, hits[] }`,
 * each hit with `fields.identifier`, `fields.mediatype` and `fields.item_size`. An account that
 * does not exist answers 400 with "could not fetch an account …". (The older search services ask
 * for the uploader's e-mail address, which archive.org no longer shows to visitors, so they
 * cannot be used to go from a profile link to uploads.)
 *
 * Limits that shape this file:
 *   - The service refuses to page past 10,000 results. Newest first, so an account with more
 *     than that still has its NEW uploads found on every later check; the listing says it was
 *     cut short.
 *   - Favourites are a different page element and are never asked for. Collections the account
 *     created appear among its uploads and are left out here (so is the account's own page).
 *   - Every request goes through one shared `Pace`: a "slow down" from archive.org makes the
 *     listing wait, for a bounded time.
 */

export const ACCOUNT_PAGE_SIZE = 1000;
/** archive.org's own ceiling for paged results. */
export const ACCOUNT_LIST_LIMIT = 10_000;

/** archive.org has no account with that name. */
export class IaAccountNotFoundError extends Error {
  constructor(public readonly handle: string) {
    super(`archive.org account not found: @${handle}`);
    this.name = 'IaAccountNotFoundError';
  }
}

/** The characters an archive.org account name (the part after `@`) is made of. */
const HANDLE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function isAccountHandle(handle: string): boolean {
  return HANDLE.test(handle);
}

/**
 * What someone typed → an archive.org account name without its `@`, or null when it is not an
 * account. Accepts `@name` and the profile link (`archive.org/details/@name`, with or without
 * `https://` and `www.`, with or without a tab or query after it). A bare `name` without `@` is
 * an item, not an account, and gives null. Nothing typed here can choose the host that is asked:
 * only the name is kept, and it must consist of account-name characters.
 */
export function parseAccountHandle(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (!raw || raw.length > 500) return null;
  const link = /^(?:https?:\/\/)?(?:www\.)?archive\.org\/details\/([^/?#\s]+)(?:[/?#]\S*)?$/i.exec(raw);
  let name = link ? link[1]! : raw;
  if (link) {
    try {
      name = decodeURIComponent(name);
    } catch {
      return null;
    }
  }
  if (!name.startsWith('@')) return null;
  name = name.slice(1);
  return HANDLE.test(name) ? name : null;
}

export interface AccountUpload {
  identifier: string;
  mediatype: string;
  /** Size of the whole item on archive.org in bytes, when the list says. */
  itemSize: number | null;
}

/** Why a list is not whole. */
export type CutShort = 'too-many' | 'slow-down' | 'broke-off' | 'ended-early';

export interface AccountListing {
  handle: string;
  /** How many entries archive.org says the account's upload list has (collections included). */
  total: number;
  /** The uploads, newest first, each once. */
  uploads: AccountUpload[];
  /** Entries left out because they are collections (or the account's own page), not uploads. */
  collectionsLeftOut: number;
  /** null = the whole list arrived. */
  cutShort: CutShort | null;
}

export interface ListAccountUploadsOptions {
  fetchImpl?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  /** How long to sit out "slow down" answers with nothing getting through. Default 150 s. */
  patienceMs?: number;
  /** Called when the whole listing waits because archive.org asked it to slow down. */
  onSlowDown?: (waitMs: number) => void;
  /** Deadline for one page. Default 2 minutes. */
  pageTimeoutMs?: number;
  /** For tests. */
  pageSize?: number;
  limit?: number;
}

/** The address of one page of an account's uploads. The name only ever lands in the query. */
export function accountUploadsUrl(handle: string, page: number, pageSize = ACCOUNT_PAGE_SIZE): string {
  if (!HANDLE.test(handle)) throw new Error('not an archive.org account name');
  const u = new URL('/services/search/beta/page_production/', ARCHIVE_ORG_BASE);
  u.search = new URLSearchParams({
    page_type: 'account_details',
    page_target: `@${handle}`,
    page_elements: '["uploads"]',
    hits_per_page: String(pageSize),
    page: String(page),
    sort: 'addeddate:desc',
    aggregations: 'false',
    fields: 'identifier,mediatype,item_size',
  }).toString();
  return u.toString();
}

interface PageAnswer {
  total: number;
  hits: Array<{ identifier: string; mediatype: string; itemSize: number | null; isItem: boolean }>;
}

function readPage(handle: string, status: number, text: string): PageAnswer {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error('archive.org sent a list of uploads that could not be read');
  }
  const response = (doc as { response?: Record<string, unknown> } | null)?.response;
  const message = String((response?.error as { message?: unknown } | undefined)?.message ?? '');
  if (status === 400 || status === 404) {
    if (status === 404 || /could not fetch an account/i.test(message)) throw new IaAccountNotFoundError(handle);
    throw new Error(`archive.org refused the list of uploads (${status})`);
  }
  const body = response?.body as { page_elements?: { uploads?: { hits?: unknown } } } | null | undefined;
  const block = body?.page_elements?.uploads?.hits as { total?: unknown; hits?: unknown } | undefined;
  if (!block || !Array.isArray(block.hits)) {
    throw new Error('archive.org sent a list of uploads that could not be read');
  }
  const total = Number(block.total);
  const hits = block.hits.flatMap((h) => {
    const hit = h as { hit_type?: unknown; fields?: Record<string, unknown> } | null;
    const identifier = hit?.fields?.identifier;
    if (typeof identifier !== 'string' || !identifier) return [];
    const size = Number(hit?.fields?.item_size);
    return [{
      identifier,
      mediatype: typeof hit?.fields?.mediatype === 'string' ? (hit.fields.mediatype as string) : '',
      itemSize: Number.isFinite(size) && size >= 0 ? size : null,
      isItem: hit?.hit_type === undefined || hit.hit_type === 'item',
    }];
  });
  return { total: Number.isFinite(total) && total >= 0 ? total : hits.length, hits };
}

/**
 * Every public upload of `handle`, newest first. Throws IaAccountNotFoundError when archive.org
 * has no such account, IaRateLimitedError when it kept asking to slow down before ANY page
 * arrived, and whatever went wrong when the first page could not be had. Once a page has arrived,
 * trouble no longer throws: what was listed is returned with `cutShort` saying it is not whole.
 */
export async function listAccountUploads(
  handle: string,
  options: ListAccountUploadsOptions = {},
): Promise<AccountListing> {
  if (!HANDLE.test(handle)) throw new IaAccountNotFoundError(handle);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pageSize = options.pageSize ?? ACCOUNT_PAGE_SIZE;
  const limit = options.limit ?? ACCOUNT_LIST_LIMIT;
  const pace = new Pace({
    sleep,
    patienceMs: options.patienceMs ?? 150_000,
    ...(options.onSlowDown ? { onWait: options.onSlowDown } : {}),
  });

  const seen = new Set<string>();
  const uploads: AccountUpload[] = [];
  let collectionsLeftOut = 0;
  let total = 0;
  let cutShort: CutShort | null = null;
  const lastPage = Math.max(1, Math.floor(limit / pageSize));

  for (let page = 1; ; page++) {
    let answer: PageAnswer;
    try {
      const signal = AbortSignal.any([
        ...(options.signal ? [options.signal] : []),
        AbortSignal.timeout(options.pageTimeoutMs ?? 120_000),
      ]);
      const got = await fetchArchiveOrgText(accountUploadsUrl(handle, page, pageSize), {
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        sleep,
        signal,
        pace,
        passStatuses: [400, 404],
      });
      answer = readPage(handle, got.status, got.text);
    } catch (err) {
      // Stopped by a person, or nothing listed yet: that is the caller's to report.
      if (options.signal?.aborted || page === 1) throw err;
      cutShort = err instanceof IaRateLimitedError ? 'slow-down' : 'broke-off';
      break;
    }
    if (page === 1) total = answer.total;
    for (const h of answer.hits) {
      if (seen.has(h.identifier)) continue; // the list moved while it was being read
      seen.add(h.identifier);
      if (!h.isItem || h.mediatype === 'collection' || h.mediatype === 'account' || h.identifier.startsWith('@')) {
        collectionsLeftOut += 1;
        continue;
      }
      uploads.push({ identifier: h.identifier, mediatype: h.mediatype, itemSize: h.itemSize });
    }
    if (seen.size >= total) break;
    if (answer.hits.length === 0) {
      cutShort = 'ended-early'; // archive.org promised more than it gave
      break;
    }
    if (page >= lastPage) {
      cutShort = total > limit ? 'too-many' : 'ended-early';
      break;
    }
  }
  return { handle, total, uploads, collectionsLeftOut, cutShort };
}

/** A list that is not whole, said in words (a full sentence), or '' when it is. */
export function cutShortSentence(listing: Pick<AccountListing, 'cutShort' | 'total'>): string {
  switch (listing.cutShort) {
    case 'too-many':
      return `This account has ${listing.total.toLocaleString('en-US')} entries, more than archive.org lists at once: only the newest ${ACCOUNT_LIST_LIMIT.toLocaleString('en-US')} were looked at. Older uploads are not included.`;
    case 'slow-down':
      return 'archive.org asked to slow down before the whole list of uploads had arrived, so some uploads were not looked at. Check again later.';
    case 'broke-off':
      return 'The list of uploads from archive.org broke off before its end, so some uploads were not looked at. Check again later.';
    case 'ended-early':
      return 'archive.org sent fewer uploads than it said the account has, so some were not looked at. Check again later.';
    default:
      return '';
  }
}
