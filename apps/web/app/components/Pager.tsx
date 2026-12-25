import Link from 'next/link';
import { searchHref } from '../lib/search-href';

/**
 * Server-rendered results pager (archive.org parity). Prev/Next plus a windowed set of numbered
 * pages, each a plain <Link> built from `searchHref` so it preserves the query, mediatype and sort.
 * No client state — it mirrors how FacetRail builds its links, so SSR stays honest for deep pages.
 *
 * `basePath` is `/search`, or `/details/{id}` for a collection's item browse.
 */
export function Pager({
  page,
  totalPages,
  basePath,
  query,
  mediatype,
  sort,
}: {
  page: number;
  totalPages: number;
  basePath: string;
  query?: string;
  mediatype?: string;
  sort?: string;
}) {
  if (totalPages <= 1) return null;
  const href = (p: number) => searchHref(basePath, { query, mediatype, sort, page: p });

  // A small window of page numbers around the current page, with first/last anchors + ellipses.
  const windowSize = 2;
  const from = Math.max(1, page - windowSize);
  const to = Math.min(totalPages, page + windowSize);
  const nums: number[] = [];
  for (let p = from; p <= to; p++) nums.push(p);

  return (
    <nav className="pager" aria-label="Search results pages">
      {page > 1 ? (
        <Link className="pager-step" href={href(page - 1)} rel="prev">
          ‹ Prev
        </Link>
      ) : (
        <span className="pager-step disabled" aria-disabled="true">
          ‹ Prev
        </span>
      )}

      {from > 1 ? (
        <>
          <Link className="pager-num" href={href(1)}>
            1
          </Link>
          {from > 2 ? <span className="pager-gap">…</span> : null}
        </>
      ) : null}

      {nums.map((p) =>
        p === page ? (
          <span key={p} className="pager-num active" aria-current="page">
            {p}
          </span>
        ) : (
          <Link key={p} className="pager-num" href={href(p)}>
            {p}
          </Link>
        ),
      )}

      {to < totalPages ? (
        <>
          {to < totalPages - 1 ? <span className="pager-gap">…</span> : null}
          <Link className="pager-num" href={href(totalPages)}>
            {totalPages}
          </Link>
        </>
      ) : null}

      {page < totalPages ? (
        <Link className="pager-step" href={href(page + 1)} rel="next">
          Next ›
        </Link>
      ) : (
        <span className="pager-step disabled" aria-disabled="true">
          Next ›
        </span>
      )}
    </nav>
  );
}
