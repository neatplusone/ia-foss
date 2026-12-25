import Link from 'next/link';
import { useId } from 'react';
import { mediaType } from '../lib/media';
import { searchHref } from '../lib/search-href';
import { languageName } from '../lib/language-name';
import { collectionName } from '../lib/collection-name';
import { VALUE_FACET_FIELDS, type MediatypeFacet, type ValueFacetField, type ValueFacets } from '../lib/api';
import { canFilterBy, hasClause, toggleClause } from '../lib/query-clauses';

/** archive.org's headings for the value lists. */
const VALUE_TITLES: Record<ValueFacetField, string> = {
  year: 'Year',
  subject: 'Topics & subjects',
  collection: 'Collection',
  creator: 'Creator',
  language: 'Language',
};

/**
 * The left rail shared by the search page and a collection's item browse (archive.org parity): a
 * result count and a navigable list of mediatype facet counts. The counts ignore the active
 * mediatype clause, so every bucket stays clickable; the "All media types" bucket spans the whole
 * scope (its total is the sum of the buckets). Links preserve the free-text query and sort via
 * `searchHref`, pointed at `basePath` (`/search`, or `/details/{id}` for a collection).
 *
 * On a narrow screen the rail sits above the results, so the lists are folded under a "Filters"
 * switch (a checkbox and its label: no script, and it stays as the visitor left it while they
 * choose filters). On a wide screen the switch is not shown and the lists are always there.
 */
export function FacetRail({
  facets,
  valueFacets,
  mediatype,
  numFound,
  query = '',
  sort = '',
  basePath,
}: {
  facets: MediatypeFacet[];
  /** Search page only: the commonest years, topics, collections, creators and languages among
   *  the results. Choosing one adds it to the search; choosing it again removes it. */
  valueFacets?: ValueFacets;
  mediatype: string;
  numFound: number;
  query?: string;
  sort?: string;
  basePath: string;
}) {
  const allCount = facets.reduce((sum, f) => sum + f.count, 0);
  const foldId = useId();

  return (
    <aside className="profile-rail" aria-label="Refine results">
      <div className="rail-count">
        <b>{numFound.toLocaleString()}</b> {numFound === 1 ? 'Result' : 'Results'}
        {query ? <div className="rail-query">for “{query}”</div> : null}
      </div>
      <input type="checkbox" id={foldId} className="rail-fold-input" />
      <label htmlFor={foldId} className="rail-fold-label">
        Filters
      </label>
      <div className="rail-filters">
        <div className="facet-title">Media type</div>
        <ul className="facet">
          <li>
            <Link
              href={searchHref(basePath, { query, sort, mediatype: '' })}
              className={mediatype === '' ? 'active' : ''}
            >
              <span>All media types</span>
              <span className="facet-n">{allCount.toLocaleString()}</span>
            </Link>
          </li>
          {facets.map((f) => (
            <li key={f.mediatype}>
              <Link
                href={searchHref(basePath, { query, sort, mediatype: f.mediatype })}
                className={mediatype === f.mediatype ? 'active' : ''}
              >
                <span>{mediaType(f.mediatype).label}</span>
                <span className="facet-n">{f.count.toLocaleString()}</span>
              </Link>
            </li>
          ))}
        </ul>
        {VALUE_FACET_FIELDS.map((field) => {
          const values = (valueFacets?.[field] ?? []).filter((v) => canFilterBy(v.value));
          if (values.length === 0) return null;
          return (
            <div key={field} className="facet-group">
              <div className="facet-title">{VALUE_TITLES[field]}</div>
              <ul className="facet">
                {values.map((v) => {
                  const active = hasClause(query, field, v.value);
                  return (
                    <li key={v.value}>
                      <Link
                        href={searchHref(basePath, {
                          query: toggleClause(query, field, v.value),
                          sort,
                          mediatype,
                        })}
                        className={active ? 'active' : ''}
                        title={active ? 'Remove this filter' : undefined}
                        aria-current={active ? 'true' : undefined}
                      >
                        <span className="facet-v">
                          {field === 'language' ? languageName(v.value) : field === 'collection' ? collectionName(v.value) : v.value}
                        </span>
                        <span className="facet-n">{v.count.toLocaleString()}</span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
    </aside>
  );
}
