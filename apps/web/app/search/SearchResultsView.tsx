'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useSyncExternalStore } from 'react';
import { ResultCard, type SearchResult } from '../components/ResultCard';
import { TileThumb } from '../components/TileThumb';
import { ColumnsLogo } from '../components/icons';
import { mediaType } from '../lib/media';
import { searchHref } from '../lib/search-href';
import { formatArchived } from '../details/[identifier]/uploads-format';

/**
 * The results area of the search page (archive.org parity): a toolbar with an interactive Sort
 * control and a grid/list/compact view toggle, above the results. The server has already applied
 * the query, mediatype and sort (so result sets larger than one page stay honest); changing the
 * sort re-navigates (server re-fetch), while the view mode is a client-side display preference
 * that this browser remembers.
 *
 * Each view has its own markup: the grid is tiles, the list is one row per item with a small
 * picture and its details, the compact view is a table. (The tile in a one-column layout is a
 * single picture as wide as the page, which is what the list and compact views used to show.)
 */
type View = 'grid' | 'list' | 'compact';

/** What a row can show beyond the tile's fields. All optional: a surface that does not carry a
 *  field simply leaves its line or cell out. */
export type ResultItem = SearchResult & {
  /** When the item was archived (ISO). */
  addeddate?: string;
  subject?: string[];
  collection?: string[];
  description?: string;
};

/**
 * The chosen view, remembered per browser. Read through `useSyncExternalStore` so the server and
 * the first client render agree on the grid, and the stored choice is applied right after.
 * Storage can be unavailable (private windows, blocked site data): the choice then still holds
 * for as long as the page is open.
 */
const VIEW_KEY = 'ia-foss:results-view';
const viewListeners = new Set<() => void>();
let chosenView: View | null = null;

function isView(v: unknown): v is View {
  return v === 'grid' || v === 'list' || v === 'compact';
}
function readView(): View {
  if (chosenView) return chosenView;
  try {
    const stored = window.localStorage.getItem(VIEW_KEY);
    if (isView(stored)) return stored;
  } catch {
    /* no storage: fall through to the grid. */
  }
  return 'grid';
}
function writeView(next: View) {
  chosenView = next;
  try {
    window.localStorage.setItem(VIEW_KEY, next);
  } catch {
    /* no storage: remembered until the page is closed. */
  }
  for (const l of viewListeners) l();
}
function subscribeView(onChange: () => void) {
  // Another tab changed it: follow that tab rather than this one's earlier choice.
  const onStorage = (e: StorageEvent) => {
    if (e.key !== VIEW_KEY) return;
    chosenView = null;
    onChange();
  };
  viewListeners.add(onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    viewListeners.delete(onChange);
    window.removeEventListener('storage', onStorage);
  };
}

// Only sorts the ITEMS search backend actually supports (parseSort: relevance, downloads, addeddate).
const SORTS: { value: string; label: string }[] = [
  { value: '', label: 'Relevance' },
  { value: '-addeddate', label: 'Date added (newest)' },
  { value: 'addeddate', label: 'Date added (oldest)' },
  { value: '-downloads', label: 'Most downloaded' },
  { value: 'downloads', label: 'Fewest downloads' },
];

function GridIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden fill="currentColor">
      <rect x="1" y="1" width="6" height="6" rx="1" />
      <rect x="9" y="1" width="6" height="6" rx="1" />
      <rect x="1" y="9" width="6" height="6" rx="1" />
      <rect x="9" y="9" width="6" height="6" rx="1" />
    </svg>
  );
}
function ListIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden fill="currentColor">
      <rect x="1" y="2" width="4" height="4" rx="1" />
      <rect x="7" y="2.8" width="8" height="2.4" rx="1" />
      <rect x="1" y="10" width="4" height="4" rx="1" />
      <rect x="7" y="10.8" width="8" height="2.4" rx="1" />
    </svg>
  );
}
function CompactIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden fill="currentColor">
      <rect x="1" y="2" width="14" height="1.8" rx="0.9" />
      <rect x="1" y="5.1" width="14" height="1.8" rx="0.9" />
      <rect x="1" y="8.2" width="14" height="1.8" rx="0.9" />
      <rect x="1" y="11.3" width="14" height="1.8" rx="0.9" />
    </svg>
  );
}

/** The small picture at the left of a list or compact row, linked to the item. */
function RowThumb({ item }: { item: ResultItem }) {
  return (
    <Link
      href={`/details/${encodeURIComponent(item.identifier)}`}
      className="row-thumb"
      tabIndex={-1}
      aria-hidden
    >
      {item.thumbUrl ? <TileThumb src={item.thumbUrl} /> : <ColumnsLogo />}
    </Link>
  );
}

/** List view: picture, title, creator, dates and counts, topics, collections, description. */
function ListRow({ item }: { item: ResultItem }) {
  const mt = mediaType(item.mediatype);
  const archived = formatArchived(item.addeddate);
  const topics = item.subject?.join(', ');
  const collections = item.collection?.join(', ');
  const description = item.description?.trim();
  return (
    <div className="upload-list-row" role="listitem">
      <RowThumb item={item} />
      <div className="ulr-body">
        <Link href={`/details/${encodeURIComponent(item.identifier)}`} className="ulr-title">
          {item.title}
        </Link>
        {item.creator?.length ? (
          <div className="ulr-field">
            <span className="u-label">by</span> {item.creator.join(', ')}
          </div>
        ) : null}
        {archived && (
          <div className="ulr-field">
            <span className="u-label">Archived:</span> {archived}
          </div>
        )}
        <div className="ulr-field">
          <span className="u-label">Views:</span> {(item.views ?? 0).toLocaleString()}
        </div>
        {topics && (
          <div className="ulr-field">
            <span className="u-label">Topics:</span> {topics}
          </div>
        )}
        {collections && (
          <div className="ulr-field">
            <span className="u-label">Collections:</span> {collections}
          </div>
        )}
        {description && <div className="ulr-field ulr-desc">{description}</div>}
      </div>
      <span className="ulr-type glyph" title={mt.label} style={{ color: mt.color }}>
        <mt.Icon size={22} aria-hidden />
      </span>
    </div>
  );
}

/** Compact view: one table line per item. */
function CompactRow({ item }: { item: ResultItem }) {
  const mt = mediaType(item.mediatype);
  return (
    <div className="upload-trow" role="row">
      <span className="utc utc-title" role="cell">
        <RowThumb item={item} />
        <Link href={`/details/${encodeURIComponent(item.identifier)}`} className="utc-titletext">
          {item.title}
        </Link>
      </span>
      <span className="utc utc-creator" role="cell">
        {item.creator?.join(', ') ?? ''}
      </span>
      <span className="utc utc-archived" role="cell">
        {formatArchived(item.addeddate)}
      </span>
      <span className="utc utc-type" role="cell" title={mt.label} style={{ color: mt.color }}>
        <mt.Icon size={16} aria-hidden />
      </span>
      <span className="utc utc-views" role="cell">
        {(item.views ?? 0).toLocaleString()}
      </span>
    </div>
  );
}

export function SearchResultsView({
  items,
  query,
  mediatype,
  sort,
  basePath = '/search',
  emptyNote,
}: {
  items: ResultItem[];
  query: string;
  mediatype: string;
  sort: string;
  /** Where sort changes re-navigate: `/search`, or `/details/{id}` for a collection browse. */
  basePath?: string;
  emptyNote: string;
}) {
  const router = useRouter();
  const view = useSyncExternalStore<View>(subscribeView, readView, () => 'grid');
  const setView = writeView;

  function changeSort(next: string) {
    router.push(searchHref(basePath, { query, mediatype, sort: next }));
  }

  return (
    <div className="profile-main">
      <div className="profile-toolbar">
        <label className="sort-by">
          <span>Sort by</span>
          <select value={sort} onChange={(e) => changeSort(e.target.value)}>
            {SORTS.map((s) => (
              <option key={s.value || 'relevance'} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <div className="view-toggle" role="group" aria-label="Result layout">
          <button
            type="button"
            className={view === 'grid' ? 'active' : ''}
            onClick={() => setView('grid')}
            aria-label="Grid view"
            aria-pressed={view === 'grid'}
          >
            <GridIcon />
          </button>
          <button
            type="button"
            className={view === 'list' ? 'active' : ''}
            onClick={() => setView('list')}
            aria-label="List view"
            aria-pressed={view === 'list'}
          >
            <ListIcon />
          </button>
          <button
            type="button"
            className={view === 'compact' ? 'active' : ''}
            onClick={() => setView('compact')}
            aria-label="Compact view"
            aria-pressed={view === 'compact'}
          >
            <CompactIcon />
          </button>
        </div>
      </div>

      {items.length > 0 ? (
        view === 'list' ? (
          <div className="results-list" role="list">
            {items.map((it) => (
              <ListRow key={it.identifier} item={it} />
            ))}
          </div>
        ) : view === 'compact' ? (
          <div className="results-compact" role="table" aria-label="Results">
            <div className="upload-thead" role="row">
              <span className="utc utc-title" role="columnheader">
                Title
              </span>
              <span className="utc utc-creator" role="columnheader">
                Creator
              </span>
              <span className="utc utc-archived" role="columnheader">
                Archived
              </span>
              <span className="utc utc-type" role="columnheader">
                Type
              </span>
              <span className="utc utc-views" role="columnheader">
                Views
              </span>
            </div>
            {items.map((it) => (
              <CompactRow key={it.identifier} item={it} />
            ))}
          </div>
        ) : (
          <div className="results-grid">
            {items.map((it) => (
              <ResultCard key={it.identifier} item={it} />
            ))}
          </div>
        )
      ) : (
        <p className="empty-note">{emptyNote}</p>
      )}
    </div>
  );
}
