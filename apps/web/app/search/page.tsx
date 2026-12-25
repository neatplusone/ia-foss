import { redirect } from 'next/navigation';
import { pageMetadata, pageTitle } from '../lib/page-title';
import { SiteSearch } from '../components/SiteSearch';
import { FacetRail } from '../components/FacetRail';
import { Pager } from '../components/Pager';
import { SearchResultsView } from './SearchResultsView';
import { fetchSearch, thumbnailUrl } from '../lib/api';

export const dynamic = 'force-dynamic';

/** Results per page — matches fetchSearch's default `rows` (archive.org's 50). */
const PAGE_SIZE = 50;

export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<{ query?: string }>;
}) {
  const query = ((await searchParams).query ?? '').trim();
  return pageMetadata(pageTitle(query ? `Search: ${query}` : 'Search'));
}

export default async function SearchPage({
  searchParams,
}: {
  searchParams: Promise<{
    query?: string;
    mediatype?: string;
    scope?: string;
    sort?: string;
    page?: string;
  }>;
}) {
  const sp = await searchParams;
  const query = sp.query ?? '';
  const mediatype = sp.mediatype ?? '';
  const scope = sp.scope === 'text' ? 'text' : 'metadata';
  const sort = sp.sort ?? '';
  const page = Math.max(1, Math.floor(Number(sp.page)) || 1);
  const { docs, numFound, facets = [], valueFacets, error } = await fetchSearch(query, mediatype, sort, {
    facets: true,
    valueFacets: true,
    start: (page - 1) * PAGE_SIZE,
  });
  const totalPages = Math.max(1, Math.ceil(numFound / PAGE_SIZE));
  // A page past the end goes to the last real page instead of an empty list.
  if (!error && page > totalPages) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(sp)) if (typeof v === 'string' && v && k !== 'page') qs.set(k, v);
    if (totalPages > 1) qs.set('page', String(totalPages));
    const tail = qs.toString();
    redirect(`/search${tail ? `?${tail}` : ''}`);
  }

  // "Web" as a kind of item: saved pages are not items, they are in the Wayback Machine. With
  // nothing else asked for and nothing found, that is where the visitor wanted to go.
  if (mediatype === 'web' && !query && !error && numFound === 0) redirect('/web');

  // Every tile asks for the item's thumbnail; one that has none falls back to the logo.
  const items = docs.map((d) => ({ ...d, thumbUrl: thumbnailUrl(d.identifier) }));

  const emptyNote = error
    ? 'Search is not available right now. Please try again in a moment.'
    : query || mediatype
      ? 'No results match your search.'
      : 'Enter a query to search the library.';

  return (
    <main className="content">
      <div className="container">
        {/* Keyed on the query: a filter chosen in the rail changes the query without a full page
            load, and the box must show what is now being searched. */}
        <SiteSearch
          key={`${query}\u0000${mediatype}`}
          initialQuery={query}
          initialMediatype={mediatype}
          initialScope={scope}
        />

        {scope === 'text' ? (
          <p className="scope-note">
            Searching titles, descriptions and other item details. Searching inside the text of
            books and transcripts is not available yet.
          </p>
        ) : null}

        <div className="profile-results">
          <FacetRail
            facets={facets}
            valueFacets={valueFacets}
            mediatype={mediatype}
            numFound={numFound}
            query={query}
            sort={sort}
            basePath="/search"
          />

          <SearchResultsView
            items={items}
            query={query}
            mediatype={mediatype}
            sort={sort}
            basePath="/search"
            emptyNote={emptyNote}
          />
        </div>

        <Pager
          page={page}
          totalPages={totalPages}
          basePath="/search"
          query={query}
          mediatype={mediatype}
          sort={sort}
        />
      </div>
    </main>
  );
}
