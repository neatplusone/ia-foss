'use client';

import { Fragment, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ResultCard, type SearchResult } from '../../components/ResultCard';
import { ColumnsLogo } from '../../components/icons';
import { mediaType } from '../../lib/media';
import { formatArchived } from './uploads-format';
import { useOwner } from './ProfileOwnerContext';
import {
  buildFacetGroups,
  emptySelections,
  FACET_ROW_LIMIT,
  hasAnySelection,
  passesFacets,
  passesYearRange,
  toggleSelection,
  yearBounds,
  yearHistogram,
  yearRangeActive,
  type FacetableItem,
  type FacetKey,
  type FacetSelections,
  type YearBar,
  type YearRange,
} from './facets';

/** A profile result tile with the extra fields we can sort/facet on. */
export interface ProfileItem extends FacetableItem {
  downloads?: number;
  /** The item's archived timestamp (ISO), shown in the list/compact "Archived" column. */
  addeddate?: string;
}

type SortKey = 'date' | 'views' | 'downloads' | 'favorites' | 'title';
type SortDir = 'desc' | 'asc';
type View = 'grid' | 'list' | 'compact';

const SORTS: { key: SortKey; label: string }[] = [
  { key: 'date', label: 'Date archived' },
  { key: 'views', label: 'Views' },
  { key: 'downloads', label: 'Downloads' },
  { key: 'favorites', label: 'Favorites' },
  { key: 'title', label: 'Title' },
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

/** The media-type glyph shown on a Media Type facet row (archive.org shows a type icon per row). */
function FacetTypeIcon({ type }: { type: string }) {
  const mt = mediaType(type);
  return (
    <span className="facet-icon" style={{ color: mt.color }} aria-hidden>
      <mt.Icon size={14} />
    </span>
  );
}

/** Owner-grid visibility badge (same rule as ResultCard): shown only on the owner's own profile for a
 *  non-public / darkened item, so the list/compact views don't regress the badge the grid shows. */
function ownerBadge(item: SearchResult): { label: string; cls: string } | null {
  if (item.darkened) return { label: 'Removed', cls: 'badge-darkened' };
  if (item.visibility === 'private') return { label: 'Private', cls: 'badge-private' };
  if (item.visibility === 'unlisted') return { label: 'Unlisted', cls: 'badge-unlisted' };
  return null;
}

/** The item thumbnail (image when present, else the Columns logo), linked to its details page.
 *  Shared by the list + compact rows; mirrors ResultCard's thumb logic. */
function RowThumb({ item, badge }: { item: ProfileItem; badge?: boolean }) {
  const b = badge ? ownerBadge(item) : null;
  return (
    <Link href={`/details/${encodeURIComponent(item.identifier)}`} className="row-thumb">
      {b && <span className={`vis-badge ${b.cls}`}>{b.label}</span>}
      {item.thumbUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={item.thumbUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
      ) : (
        <ColumnsLogo />
      )}
    </Link>
  );
}

/**
 * The profile Uploads "list" view row (archive.org's middle view): a ~96px thumbnail at the left, a
 * block of bold-labelled detail fields (Archived / All-time views / Topics / Collections — each
 * omitted when the item has no value), and the media-type glyph floated at the row's right edge.
 * (archive.org also shows a description paragraph; we don't project description, so it's omitted —
 * archive.org omits it too when absent.) The Archived date is YYYY-MM-DD (house rule), NOT
 * archive.org's `Mon DD, YYYY`.
 */
function UploadListRow({ item }: { item: ProfileItem }) {
  const mt = mediaType(item.mediatype);
  const archived = formatArchived(item.addeddate);
  const topics = item.subject?.join(', ');
  const collections = item.collection?.join(', ');
  return (
    <div className="upload-list-row">
      <RowThumb item={item} badge />
      <div className="ulr-body">
        <Link href={`/details/${encodeURIComponent(item.identifier)}`} className="ulr-title">
          {item.title}
        </Link>
        {archived && (
          <div className="ulr-field">
            <span className="u-label">Archived:</span> {archived}
          </div>
        )}
        <div className="ulr-field">
          <span className="u-label">All-time views:</span> {(item.views ?? 0).toLocaleString()}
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
      </div>
      <span className="ulr-type glyph" title={mt.label} style={{ color: mt.color }} aria-hidden>
        <mt.Icon size={22} />
      </span>
    </div>
  );
}

/** The header row of the compact columnar table (archive.org's rightmost view). Columns, in order:
 *  Title | Creator | Archived | Type | All-time views (views right-aligned over its column). */
function UploadTableHead() {
  return (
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
        All-time views
      </span>
    </div>
  );
}

/** One row of the compact columnar table: a small thumbnail + title (Title cell), creator, archived
 *  date, media-type glyph (Type, centered), and all-time views (right-aligned). */
function UploadTableRow({ item }: { item: ProfileItem }) {
  const mt = mediaType(item.mediatype);
  const archived = formatArchived(item.addeddate);
  const badge = ownerBadge(item);
  return (
    <div className="upload-trow" role="row">
      <span className="utc utc-title" role="cell">
        <RowThumb item={item} />
        <Link href={`/details/${encodeURIComponent(item.identifier)}`} className="utc-titletext">
          {item.title}
        </Link>
        {badge && <span className={`vis-badge ${badge.cls}`}>{badge.label}</span>}
      </span>
      <span className="utc utc-creator" role="cell">
        {item.creator?.join(', ') ?? ''}
      </span>
      <span className="utc utc-archived" role="cell">
        {archived}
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

/**
 * archive.org's leading "Year Published" control: a dual-handle slider over a small per-year
 * histogram, with From/To numeric inputs, filtering on publication year. Both range inputs share one
 * track (the thumbs stay grabbable via pointer-events on the thumb only); the numeric inputs are the
 * reliable fallback. A window dragged back to the full data bounds clears the filter (range → null).
 */
function YearPublished({
  bounds,
  histogram,
  range,
  onChange,
}: {
  bounds: YearRange;
  histogram: YearBar[];
  range: YearRange | null;
  onChange: (r: YearRange | null) => void;
}) {
  const from = range?.from ?? bounds.from;
  const to = range?.to ?? bounds.to;
  const span = Math.max(1, bounds.to - bounds.from);
  const maxCount = Math.max(1, ...histogram.map((b) => b.count));
  const pct = (y: number) => ((y - bounds.from) / span) * 100;
  const active = yearRangeActive(range, bounds);

  // Commit a [lo, hi] window: round + clamp into the data bounds, and collapse a full-width window to
  // null so it stops constraining (and items with no year come back). Callers pass already-ordered
  // ends (the sliders clamp against the opposite handle; the numeric boxes order on commit).
  const setWindow = (lo: number, hi: number) => {
    const a = Math.min(Math.max(Math.round(lo), bounds.from), bounds.to);
    const b = Math.min(Math.max(Math.round(hi), bounds.from), bounds.to);
    onChange(a === bounds.from && b === bounds.to ? null : { from: Math.min(a, b), to: Math.max(a, b) });
  };

  // The numeric boxes hold a free-typed DRAFT and only commit on blur/Enter — so partial digits
  // (e.g. "20" on the way to "2000") aren't clamped mid-keystroke. They re-sync whenever the
  // committed window changes (slider drag, Clear all, reset).
  const [draftFrom, setDraftFrom] = useState(String(from));
  const [draftTo, setDraftTo] = useState(String(to));
  useEffect(() => setDraftFrom(String(from)), [from]);
  useEffect(() => setDraftTo(String(to)), [to]);
  const commitDrafts = () => {
    const lo = draftFrom.trim() === '' || Number.isNaN(Number(draftFrom)) ? from : Number(draftFrom);
    const hi = draftTo.trim() === '' || Number.isNaN(Number(draftTo)) ? to : Number(draftTo);
    setWindow(lo, hi);
  };
  const onKey = (e: { key: string; currentTarget: HTMLInputElement }) => {
    if (e.key === 'Enter') e.currentTarget.blur();
  };

  return (
    <div className="facet-group year-pub">
      <div className="facet-title">Year Published</div>
      <div className="year-hist" aria-hidden>
        {histogram.map((b) => (
          <span
            key={b.year}
            className={`year-bar${b.year >= from && b.year <= to ? ' in-range' : ''}`}
            style={{ left: `${pct(b.year)}%`, height: `${Math.max(8, (b.count / maxCount) * 100)}%` }}
            title={`${b.year}: ${b.count.toLocaleString()}`}
          />
        ))}
      </div>
      <div className="year-track">
        <input
          type="range"
          className="year-range"
          min={bounds.from}
          max={bounds.to}
          step={1}
          value={from}
          onChange={(e) => setWindow(Math.min(Number(e.target.value), to), to)}
          aria-label="Earliest year"
        />
        <input
          type="range"
          className="year-range"
          min={bounds.from}
          max={bounds.to}
          step={1}
          value={to}
          onChange={(e) => setWindow(from, Math.max(Number(e.target.value), from))}
          aria-label="Latest year"
        />
      </div>
      <div className="year-inputs">
        <input
          type="number"
          className="year-num"
          min={bounds.from}
          max={bounds.to}
          value={draftFrom}
          onChange={(e) => setDraftFrom(e.target.value)}
          onBlur={commitDrafts}
          onKeyDown={onKey}
          aria-label="From year"
        />
        <span className="year-dash" aria-hidden>
          –
        </span>
        <input
          type="number"
          className="year-num"
          min={bounds.from}
          max={bounds.to}
          value={draftTo}
          onChange={(e) => setDraftTo(e.target.value)}
          onBlur={commitDrafts}
          onKeyDown={onKey}
          aria-label="To year"
        />
        {active && (
          <button
            type="button"
            className="year-reset"
            onClick={() => onChange(null)}
            aria-label="Reset year range"
            title="Reset year range"
          >
            ×
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * The archive.org-style results area of a profile tab: a left rail with the result count and a
 * collapsible multi-facet "Filters" rail (Media Type / Year / Subject / Collection / Creator /
 * Language — each a multi-select checkbox list with honest counts; empty facets hidden), a toolbar
 * (Sort by + direction / Search uploads / grid-list-compact view), and the results in the chosen
 * layout. All sorting, searching and faceting run CLIENT-SIDE over the items the server already
 * loaded (which arrive newest-first, so "Date archived" is their fetch order) — no extra requests,
 * and the facet counts are honest (OR within a facet, AND across facets). The rail leads with
 * archive.org's "Year Published" dual-handle range slider (publication-year window, AND-combined
 * with the checkbox facets). See ./facets for the pure logic.
 */
export function ProfileUploads({
  items,
  searchLabel = 'Search uploads',
  emptyNote = 'No public items yet.',
}: {
  items: ProfileItem[];
  searchLabel?: string;
  emptyNote?: string;
}) {
  const [query, setQuery] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('date');
  const [dir, setDir] = useState<SortDir>('desc');
  const [view, setView] = useState<View>('grid');
  // Multi-facet selections (OR within a facet, AND across facets) + which facets are expanded past
  // their first FACET_ROW_LIMIT rows ("More…"). The whole rail is collapsible under "Filters".
  const [selections, setSelections] = useState<FacetSelections>(emptySelections);
  const [expanded, setExpanded] = useState<Partial<Record<FacetKey, boolean>>>({});
  const [filtersOpen, setFiltersOpen] = useState(false);
  // "Year Published" slider window (null = full span = inactive); null-safe against text re-search.
  const [yearRange, setYearRange] = useState<YearRange | null>(null);
  const owner = useOwner();
  const router = useRouter();
  const [removing, setRemoving] = useState(false);
  const [publishing, setPublishing] = useState(false);

  // Remove mode: only the owner, only on the uploads tab (favorites have no identifiers registered).
  const removeMode = Boolean(owner?.isOwner && owner.removeMode && owner.identifiers.length > 0);
  // Publish mode: only the owner, and only when they actually have withdrawn (publishable) items.
  const publishMode = Boolean(
    owner?.isOwner && owner.publishMode && (owner.publishableIdentifiers.length ?? 0) > 0,
  );
  const publishable = useMemo(
    () => new Set(owner?.publishableIdentifiers ?? []),
    [owner?.publishableIdentifiers],
  );
  const selected = owner?.selected ?? new Set<string>();

  async function writeSelected(
    endpoint: string,
    done: () => void,
    setBusy: (b: boolean) => void,
  ): Promise<void> {
    if (!owner || selected.size === 0) return;
    setBusy(true);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifiers: [...selected] }),
      });
      if (res.ok) {
        done();
        router.refresh();
      }
    } catch {
      // Network error — leave selection intact so the owner can retry.
    } finally {
      setBusy(false);
    }
  }

  // "Remove items" deletes for good, as on archive.org, so it asks once more before it does.
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removeProblem, setRemoveProblem] = useState<{ error: string; refused: { identifier: string; reason: string }[] } | null>(null);
  async function removeSelected(): Promise<void> {
    if (!owner || selected.size === 0) return;
    setRemoving(true);
    setRemoveProblem(null);
    try {
      const res = await fetch('/api/items/delete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifiers: [...selected] }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        refused?: { identifier: string; reason: string }[];
      };
      if (res.ok && data.ok) {
        setConfirmRemove(false);
        owner.cancelRemove();
      } else {
        setConfirmRemove(false);
        setRemoveProblem({
          error: data.error || 'The items could not be deleted just now. Please try again in a moment.',
          refused: Array.isArray(data.refused) ? data.refused : [],
        });
      }
      router.refresh();
    } catch {
      setRemoveProblem({ error: 'Could not reach the server. Please try again.', refused: [] });
    } finally {
      setRemoving(false);
    }
  }
  const publishSelected = () =>
    writeSelected('/api/items/publish', () => owner?.cancelPublish(), setPublishing);

  // Original fetch order = addeddate-descending (the server sorts uploads newest-first).
  const order = useMemo(() => {
    const m = new Map<string, number>();
    items.forEach((it, i) => m.set(it.identifier, i));
    return m;
  }, [items]);

  // The text-filtered set the facet rail and the grid both derive from ("Search uploads" narrows
  // first, so the facet counts stay honest over what the search actually shows).
  const textFiltered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? items.filter((it) => it.title.toLowerCase().includes(q)) : items;
  }, [items, query]);

  // "Year Published" slider: stable track bounds over the text set, and a histogram that honors the
  // checkbox facets (drill-down) but not the window itself (so you can always widen again).
  const yearBoundsOf = useMemo(() => yearBounds(textFiltered), [textFiltered]);
  const yearActive = yearRangeActive(yearRange, yearBoundsOf);
  const histogram = useMemo(
    () => yearHistogram(textFiltered, selections),
    [textFiltered, selections],
  );

  // Items inside the active year window feed the checkbox facet counts, so the counts stay honest
  // (AND across facets: Year Published narrows the Subject/Collection/… counts too).
  const rangeFiltered = useMemo(
    () => textFiltered.filter((it) => passesYearRange(it, yearRange, yearBoundsOf)),
    [textFiltered, yearRange, yearBoundsOf],
  );

  // The facet rail: per-dimension rows with honest counts (each facet reflects the OTHER active
  // facets), empties hidden. Rebuilt whenever the text set, the year window or any selection changes.
  const facetGroups = useMemo(
    () => buildFacetGroups(rangeFiltered, selections),
    [rangeFiltered, selections],
  );

  const anySelected = hasAnySelection(selections);
  const anyFilter = anySelected || yearActive;

  const clearAll = () => {
    setSelections(emptySelections());
    setYearRange(null);
  };

  const shown = useMemo(() => {
    const filtered = textFiltered.filter(
      (it) => passesFacets(it, selections) && passesYearRange(it, yearRange, yearBoundsOf),
    );
    const sign = dir === 'asc' ? -1 : 1;
    return [...filtered].sort((a, b) => {
      let base: number;
      if (sortKey === 'date') base = (order.get(a.identifier) ?? 0) - (order.get(b.identifier) ?? 0);
      else if (sortKey === 'title') base = a.title.localeCompare(b.title);
      else base = (b[sortKey] ?? 0) - (a[sortKey] ?? 0);
      return base * sign;
    });
  }, [textFiltered, selections, yearRange, yearBoundsOf, sortKey, dir, order]);

  const layoutClass =
    view === 'grid' ? 'results-grid' : view === 'list' ? 'results-list' : 'results-compact';

  return (
    <div className="profile-results">
      <aside className="profile-rail" aria-label="Refine results">
        <div className="rail-count">
          <b>{shown.length.toLocaleString()}</b> {shown.length === 1 ? 'Result' : 'Results'}
        </div>
        <div className="rail-filters">
          <button
            type="button"
            className="rail-filters-toggle"
            onClick={() => setFiltersOpen((o) => !o)}
            aria-expanded={filtersOpen}
          >
            <span className="chev" aria-hidden>
              {filtersOpen ? '⌄' : '›'}
            </span>{' '}
            Filters
          </button>
          {filtersOpen &&
            (facetGroups.length > 0 ? (
              <div className="facet-rail">
                {anyFilter && (
                  <button type="button" className="facet-clear" onClick={clearAll}>
                    Clear all filters
                  </button>
                )}
                {yearBoundsOf && yearBoundsOf.from < yearBoundsOf.to && (
                  <YearPublished
                    bounds={yearBoundsOf}
                    histogram={histogram}
                    range={yearRange}
                    onChange={setYearRange}
                  />
                )}
                {facetGroups.map((group) => {
                  const isExpanded = expanded[group.key] ?? false;
                  const rows = isExpanded ? group.rows : group.rows.slice(0, FACET_ROW_LIMIT);
                  return (
                    <div className="facet-group" key={group.key}>
                      <div className="facet-title">{group.label}</div>
                      <ul className="facet-list">
                        {rows.map((row) => (
                          <li key={row.value}>
                            <label className={`facet-check${row.checked ? ' is-checked' : ''}`}>
                              <input
                                type="checkbox"
                                checked={row.checked}
                                onChange={() =>
                                  setSelections((s) => toggleSelection(s, group.key, row.value))
                                }
                              />
                              {group.icon ? <FacetTypeIcon type={row.value} /> : null}
                              <span className="facet-label" title={row.label}>
                                {row.label}
                              </span>
                              <span className="facet-n">{row.count.toLocaleString()}</span>
                            </label>
                          </li>
                        ))}
                      </ul>
                      {group.rows.length > FACET_ROW_LIMIT && (
                        <button
                          type="button"
                          className="facet-more"
                          onClick={() =>
                            setExpanded((e) => ({ ...e, [group.key]: !isExpanded }))
                          }
                        >
                          {isExpanded ? 'Less' : 'More…'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="facet-empty">No filters available.</p>
            ))}
        </div>
      </aside>

      <div className="profile-main">
        <div className="profile-toolbar">
          <div className="sort-group">
            <button
              type="button"
              className="sort-dir"
              onClick={() => setDir((d) => (d === 'desc' ? 'asc' : 'desc'))}
              title={dir === 'desc' ? 'Descending — click for ascending' : 'Ascending — click for descending'}
              aria-label={`Sort direction: ${dir === 'desc' ? 'descending' : 'ascending'}`}
            >
              <span aria-hidden>{dir === 'desc' ? '↓' : '↑'}</span>
            </button>
            <label className="sort-by">
              <span>Sort by</span>
              <select value={sortKey} onChange={(e) => setSortKey(e.target.value as SortKey)}>
                {SORTS.map((s) => (
                  <option key={s.key} value={s.key}>
                    {s.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="toolbar-right">
            <input
              className="search-uploads"
              type="search"
              placeholder={searchLabel}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={searchLabel}
            />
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
        </div>

        {removeMode ? (
          <div className="remove-bar" role="region" aria-label="Select items to remove">
            <span className="remove-bar-title">Select items to remove</span>
            <div className="remove-bar-actions">
              <button type="button" className="btn-ghost" onClick={() => owner?.selectAll()}>
                Select all
              </button>
              <button type="button" className="btn-ghost" onClick={() => owner?.unselectAll()}>
                Unselect all
              </button>
              <button
                type="button"
                className="btn-danger"
                disabled={selected.size === 0 || removing || confirmRemove}
                onClick={() => {
                  setRemoveProblem(null);
                  setConfirmRemove(true);
                }}
              >
                {`Remove selected items (${selected.size})`}
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  setConfirmRemove(false);
                  setRemoveProblem(null);
                  owner?.cancelRemove();
                }}
              >
                Cancel
              </button>
            </div>
            {confirmRemove && selected.size > 0 ? (
              <div className="remove-bar-confirm" role="alertdialog" aria-label="Delete the selected items">
                <p>
                  <strong>
                    Delete {selected.size === 1 ? 'this item' : `these ${selected.size} items`} for good?
                  </strong>{' '}
                  {selected.size === 1 ? 'It' : 'They'} will be gone with all {selected.size === 1 ? 'its' : 'their'} files,
                  favourites and reviews. This cannot be undone.
                </p>
                <div className="remove-bar-actions">
                  <button type="button" className="btn-danger" disabled={removing} onClick={() => void removeSelected()}>
                    {removing ? 'Deleting…' : selected.size === 1 ? 'Delete 1 item' : `Delete ${selected.size} items`}
                  </button>
                  <button type="button" className="btn-ghost" disabled={removing} onClick={() => setConfirmRemove(false)}>
                    Keep {selected.size === 1 ? 'it' : 'them'}
                  </button>
                </div>
              </div>
            ) : null}
            {removeProblem ? (
              <div className="flag-error" role="alert">
                <p style={{ margin: 0 }}>{removeProblem.error}</p>
                {removeProblem.refused.length > 0 && (
                  <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                    {removeProblem.refused.map((r) => (
                      <li key={r.identifier}>
                        {r.identifier} — {r.reason}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : null}
            <p className="remove-bar-note">
              Removing deletes an item for good. To hide one without deleting it, open it and choose Manage → Withdraw.
            </p>
          </div>
        ) : null}

        {publishMode ? (
          <div className="remove-bar publish-bar" role="region" aria-label="Select items to publish">
            <span className="remove-bar-title">Select items to publish</span>
            <div className="remove-bar-actions">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => owner?.selectAll(owner.publishableIdentifiers)}
              >
                Select all
              </button>
              <button type="button" className="btn-ghost" onClick={() => owner?.unselectAll()}>
                Unselect all
              </button>
              <button
                type="button"
                className="btn-publish"
                disabled={selected.size === 0 || publishing}
                onClick={publishSelected}
              >
                {publishing ? 'Publishing…' : `Publish selected items (${selected.size})`}
              </button>
              <button type="button" className="btn-ghost" onClick={() => owner?.cancelPublish()}>
                Cancel
              </button>
            </div>
            <p className="remove-bar-note">
              Only your withdrawn (private) items can be published here. Publishing makes them public
              again — visible on your profile and in search.
            </p>
          </div>
        ) : null}

        {shown.length > 0 ? (
          <div className={`${layoutClass}${removeMode || publishMode ? ' is-selecting' : ''}`}>
            {/* The compact view leads with a columnar header row (not a selectable item). */}
            {view === 'compact' && <UploadTableHead />}
            {shown.map((it) => {
              // The per-view body: grid keeps the existing ResultCard tile; list + compact render the
              // richer archive.org-parity row markup.
              const body =
                view === 'grid' ? (
                  <ResultCard item={it} />
                ) : view === 'list' ? (
                  <UploadListRow item={it} />
                ) : (
                  <UploadTableRow item={it} />
                );
              // Remove mode selects any owned item; publish mode only the withdrawn (private) ones. The
              // select-tile checkbox wrapper works identically in every view.
              const selectable = removeMode || (publishMode && publishable.has(it.identifier));
              return selectable ? (
                <label
                  key={it.identifier}
                  className={`select-tile${selected.has(it.identifier) ? ' is-selected' : ''}`}
                >
                  <input
                    type="checkbox"
                    className="select-check"
                    checked={selected.has(it.identifier)}
                    onChange={() => owner?.toggle(it.identifier)}
                    aria-label={`Select ${it.title}`}
                  />
                  {body}
                </label>
              ) : (
                <Fragment key={it.identifier}>{body}</Fragment>
              );
            })}
          </div>
        ) : (
          <p className="empty-note">{query || anyFilter ? 'No items match.' : emptyNote}</p>
        )}
      </div>
    </div>
  );
}
