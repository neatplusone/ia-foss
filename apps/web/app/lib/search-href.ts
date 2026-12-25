/**
 * Build a results href for the search page and collection-item browses, preserving the free-text
 * query (search only), the mediatype facet, and the sort. Shared by the server-rendered facet rail
 * (FacetRail) and the client Sort control (SearchResultsView) so both stay in step.
 *
 * `basePath` is `/search` for the search page, or `/details/{id}` for a collection's item browse
 * (where the query is implicit in the path, so callers omit `query`).
 */
export function searchHref(
  basePath: string,
  params: { query?: string; mediatype?: string; sort?: string; page?: number },
): string {
  const sp = new URLSearchParams();
  if (params.query) sp.set('query', params.query);
  if (params.mediatype) sp.set('mediatype', params.mediatype);
  if (params.sort) sp.set('sort', params.sort);
  // Page 1 is the implicit default — omit it so first-page URLs stay clean and sort/facet links
  // (which rebuild the href without a page) naturally reset to page 1.
  if (params.page && params.page > 1) sp.set('page', String(params.page));
  const qs = sp.toString();
  return `${basePath}${qs ? `?${qs}` : ''}`;
}
