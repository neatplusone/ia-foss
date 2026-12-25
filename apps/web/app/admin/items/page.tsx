import Link from 'next/link';
import { pageMetadata, pageTitle } from '../../lib/page-title';
import { ADMIN_ROLES, requireRole } from '../../lib/roles';
import { collectionTitle, listItems, MAX_BULK_ITEMS, resolveUploader, type AdminItemRow } from '../../lib/admin-items';
import {
  activeFilters, DEFAULT_SORT, FIRST_DIR, itemsHref, PAGE_SIZES, readFilter, sortLinks, type RawParams,
} from '../../lib/admin-items-filter';
import { storageLimitBytes } from '../../lib/quota';
import { formatSize } from '../../lib/format-size';
import { ItemsTable } from './ItemsTable';
import { ItemsFilters } from './ItemsFilters';

export function generateMetadata() {
  return pageMetadata(pageTitle('Items'));
}
export const dynamic = 'force-dynamic';

const SORT_WORDS = {
  title: { asc: 'By title, A to Z', desc: 'By title, Z to A' },
  uploader: { asc: 'By who uploaded them, A to Z', desc: 'By who uploaded them, Z to A' },
  kind: { asc: 'By kind, A to Z', desc: 'By kind, Z to A' },
  size: { asc: 'Smallest first', desc: 'Largest first' },
  added: { asc: 'Oldest first', desc: 'Newest first' },
} as const;

/**
 * Administration → Items: every item on the archive, a page at a time, to move some to another
 * account or put some into a collection. Owners and administrators only.
 *
 * The address carries everything shown: `q`, `kind`, `collection`, `uploader` (an account's
 * @address, email address or id; `none` = items with no account), `from`/`to` (YYYY-MM-DD),
 * `vis`, `state`, `min`/`max` (MB), `sort`/`dir`, `per`, `page`. All of it is read strictly by
 * `readFilter`; the database does the filtering and ordering.
 */
export default async function AdminItemsPage({ searchParams }: { searchParams?: Promise<RawParams> }) {
  const principal = await requireRole(ADMIN_ROLES);
  if (!principal) {
    return (
      <main className="content">
        <div className="container" style={{ maxWidth: 720 }}>
          <h1>Items</h1>
          <p className="notice">This page is for the people who run this archive.</p>
        </div>
      </main>
    );
  }
  const sp = (await searchParams) ?? {};
  const askedRaw = Array.isArray(sp.uploader) ? (sp.uploader[0] ?? '') : (sp.uploader ?? '');
  const asked = askedRaw.trim();
  const uploader = asked && asked !== 'none' ? await resolveUploader(asked).catch(() => null) : null;
  const unknownUploader = Boolean(asked) && asked !== 'none' && !uploader;
  const { filter: askedFilter, ignored } = readFilter(sp, asked === 'none' ? 'none' : (uploader?.id ?? ''));

  let rows: AdminItemRow[] = [];
  let total = 0;
  let filter = askedFilter;
  let failed = false;
  let collection: { identifier: string; title: string } | null = null;
  try {
    if (filter.collection) {
      collection = { identifier: filter.collection, title: (await collectionTitle(filter.collection)) ?? filter.collection };
    }
    if (!unknownUploader) {
      const res = await listItems(filter);
      ({ rows, total } = res);
      filter = { ...filter, page: res.page };
    }
  } catch {
    failed = true;
  }
  const limit = Number(storageLimitBytes());
  const first = filter.page * filter.per;
  const active = activeFilters(filter) + (unknownUploader ? 1 : 0);
  const plainSort = filter.sort === DEFAULT_SORT && filter.dir === FIRST_DIR[filter.sort];
  const values = {
    q: filter.q,
    kind: filter.kind,
    from: filter.from,
    to: filter.to,
    vis: filter.visibility,
    state: filter.state,
    min: filter.min === null ? '' : String(filter.min),
    max: filter.max === null ? '' : String(filter.max),
    sort: plainSort ? '' : filter.sort,
    dir: plainSort ? '' : filter.dir,
    per: filter.per === PAGE_SIZES[0] ? '' : String(filter.per),
  };
  const uploaderChoice =
    asked === 'none'
      ? { id: 'none', label: 'Items with no account' }
      : uploader
        ? { id: uploader.id, label: `${uploader.name || uploader.email} (${uploader.email})` }
        : null;

  return (
    <main className="content">
      <div className="container">
        <h1 style={{ marginTop: 0 }}>Items</h1>
        <p style={{ color: 'var(--ia-muted)' }}>
          Tick items to move them to another account, or to put them into a collection while
          keeping who uploaded them. Click a column heading to change the order.
        </p>

        <ItemsFilters
          key={JSON.stringify([values, uploaderChoice?.id, collection?.identifier])}
          values={values}
          uploader={uploaderChoice}
          collection={collection}
          active={active}
        />

        {unknownUploader && (
          <p className="notice" role="alert">
            There is no account called “{asked.slice(0, 80)}”. <Link href={itemsHref(filter, { uploader: null, page: null })}>Show everyone’s items</Link>
          </p>
        )}
        {ignored.length > 0 && (
          <p className="notice" role="alert">
            Part of this page’s address could not be understood and was left out: {ignored.join(', ')}.
          </p>
        )}
        {filter.from && filter.to && filter.from > filter.to && (
          <p className="notice" role="alert">
            “Added from” is later than “Added up to”, so nothing can match.
          </p>
        )}
        {filter.min !== null && filter.max !== null && filter.min > filter.max && (
          <p className="notice" role="alert">
            “At least” is larger than “At most”, so nothing can match.
          </p>
        )}

        {failed ? (
          <p className="notice" role="alert">
            The items could not be read just now.
          </p>
        ) : (
          <>
            <p className="admin-count" role="status">
              <b>
                {total.toLocaleString('en-US')} {total === 1 ? 'item' : 'items'}
              </b>{' '}
              {active > 0 ? (total === 1 ? 'matches' : 'match') : 'on this archive'}. {SORT_WORDS[filter.sort][filter.dir]}.
              {active > 0 && (
                <>
                  {' '}
                  <Link href={itemsHref({ ...filter, uploader: '', q: '', kind: '', collection: '', from: '', to: '', visibility: '', state: '', min: null, max: null, page: 0 })}>
                    Clear filters
                  </Link>
                </>
              )}
            </p>
            {rows.length > 0 && (
              <ItemsTable rows={rows} sort={sortLinks(filter)} me={principal.userId} max={MAX_BULK_ITEMS} limit={limit > 0 ? formatSize(limit) : ''} />
            )}
          </>
        )}

        <p className="webx-meta">
          {rows.length > 0 && `${(first + 1).toLocaleString('en-US')}–${(first + rows.length).toLocaleString('en-US')} of ${total.toLocaleString('en-US')}`}{' '}
          {rows.length > 0 && filter.page > 0 && <Link href={itemsHref(filter, { page: filter.page > 1 ? String(filter.page - 1) : null })}>Previous</Link>}{' '}
          {first + rows.length < total && rows.length > 0 && <Link href={itemsHref(filter, { page: String(filter.page + 1) })}>Next</Link>}
          {total > PAGE_SIZES[0] && (
            <>
              {' · '}
              {filter.per === PAGE_SIZES[0] ? (
                <Link href={itemsHref(filter, { per: String(PAGE_SIZES[1]), page: null })}>Show {PAGE_SIZES[1]} on a page</Link>
              ) : (
                <Link href={itemsHref(filter, { per: null, page: null })}>Show {PAGE_SIZES[0]} on a page</Link>
              )}
            </>
          )}
        </p>
      </div>
    </main>
  );
}
