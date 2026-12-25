'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import type { UrlGroup } from '../lib/wayback-views';

/** archive.org-parity "URLs under this host" explorer, built over our own `/cdx` prefix feed.
 *  One row per distinct captured URL with the archive.org URLs-view columns
 *  (URL · MIME Type · From · To · Captures · Duplicates · Uniques), sortable headers, and a
 *  filter that matches URL OR MIME type. Each URL links to its own capture calendar. */

function stripScheme(u: string): string {
  return u.replace(/^https?:\/\//i, '');
}
/** `YYYYMMDDhhmmss` → `YYYY-MM-DD` (UTC); the house date rule, no time for the span display.
 *  Length-based (not a regex literal) so Turbopack/SWC's TSX parser never mis-reads it. */
function fmtDay(ts: string): string {
  return ts.length >= 8 ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}` : ts;
}

type SortKey = 'url' | 'mimetype' | 'first' | 'last' | 'captures' | 'duplicates' | 'uniques';

const COLUMNS: { key: SortKey; label: string; numeric?: boolean }[] = [
  { key: 'url', label: 'URL' },
  { key: 'mimetype', label: 'MIME Type' },
  { key: 'first', label: 'From' },
  { key: 'last', label: 'To' },
  { key: 'captures', label: 'Captures', numeric: true },
  { key: 'duplicates', label: 'Duplicates', numeric: true },
  { key: 'uniques', label: 'Uniques', numeric: true },
];

function compare(a: UrlGroup, b: UrlGroup, key: SortKey): number {
  switch (key) {
    case 'url':
      return a.urlkey.localeCompare(b.urlkey);
    case 'mimetype':
      return a.mimetype.localeCompare(b.mimetype) || a.urlkey.localeCompare(b.urlkey);
    case 'first':
      return a.first.localeCompare(b.first);
    case 'last':
      return a.last.localeCompare(b.last);
    default:
      return a[key] - b[key];
  }
}

export function WaybackUrlExplorer({ host, groups }: { host: string; groups: UrlGroup[] }) {
  const [query, setQuery] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('url');
  const [asc, setAsc] = useState(true);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? groups.filter(
          (g) => g.url.toLowerCase().includes(q) || g.mimetype.toLowerCase().includes(q),
        )
      : groups;
    const sign = asc ? 1 : -1;
    return [...filtered].sort((a, b) => compare(a, b, sortKey) * sign);
  }, [groups, query, sortKey, asc]);

  const totalCaptures = groups.reduce((n, g) => n + g.captures, 0);

  function toggleSort(key: SortKey) {
    if (key === sortKey) setAsc((v) => !v);
    else {
      setSortKey(key);
      setAsc(true);
    }
  }

  return (
    <div className="wb-explorer">
      <div className="breadcrumb">URLs captured under</div>
      <h2 style={{ marginTop: 0, wordBreak: 'break-all' }}>{host}</h2>
      <div className="wb-explorer-bar">
        <p className="count" style={{ margin: 0, color: 'var(--ia-muted)' }}>
          <b style={{ color: 'var(--ia-text)' }}>{groups.length.toLocaleString()}</b>{' '}
          {groups.length === 1 ? 'URL' : 'URLs'} ·{' '}
          <b style={{ color: 'var(--ia-text)' }}>{totalCaptures.toLocaleString()}</b> captures
        </p>
        <input
          className="search-uploads"
          type="search"
          placeholder="Filter results by URL or MIME Type (e.g. “.css”)"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Filter results by URL or MIME type"
        />
      </div>

      {groups.length === 0 ? (
        <p className="notice">
          No captures of this site are saved here. This archive only shows pages it has saved; it
          never loads them from the live web.
        </p>
      ) : shown.length === 0 ? (
        <p className="empty-note">No URLs match “{query}”.</p>
      ) : (
        <table className="meta-table capture-table wb-url-table">
          <thead>
            <tr>
              {COLUMNS.map((c) => {
                const activeCol = c.key === sortKey;
                return (
                  <th key={c.key} className={c.numeric ? 'num' : undefined}>
                    <button
                      type="button"
                      className={`wb-sort${activeCol ? ' active' : ''}`}
                      onClick={() => toggleSort(c.key)}
                      aria-sort={activeCol ? (asc ? 'ascending' : 'descending') : 'none'}
                    >
                      {c.label}
                      <span className="wb-sort-arrow" aria-hidden>
                        {activeCol ? (asc ? ' ↑' : ' ↓') : ''}
                      </span>
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {shown.map((g) => (
              <tr key={g.urlkey}>
                <td style={{ wordBreak: 'break-all' }}>
                  <Link href={`/web/*/${stripScheme(g.url)}`} title="View capture calendar">
                    {g.url}
                  </Link>
                </td>
                <td>{g.mimetype}</td>
                <td style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                  {fmtDay(g.first)}
                </td>
                <td style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                  {fmtDay(g.last)}
                </td>
                <td className="num" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {g.captures.toLocaleString()}
                </td>
                <td className="num" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {g.duplicates.toLocaleString()}
                </td>
                <td className="num" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {g.uniques.toLocaleString()}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
