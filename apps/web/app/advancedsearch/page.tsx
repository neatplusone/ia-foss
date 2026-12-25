'use client';
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { MEDIA_TYPES } from '../lib/media';
import { SearchIcon } from '../components/icons';

/** Advanced Search (archive.org-style /advancedsearch.php HTML form). Builds an IA/Solr `q`
 *  string from labeled fields, shows it live, and submits to the results page. The ITEMS
 *  engine's `/advancedsearch.php` (CONTRACT §6) honors free text + `mediatype:` in v1; richer
 *  field-scoped matching (title:/creator:/…) and sort land as the query parser grows, so the
 *  generated `q` is shown in full for use against the JSON API directly. */

interface Field {
  key: string;
  label: string;
  placeholder?: string;
}

// Field-scoped rows, in archive.org's order. Each contributes a `field:(value)` clause.
const FIELDS: Field[] = [
  { key: 'title', label: 'Title' },
  { key: 'creator', label: 'Creator' },
  { key: 'subject', label: 'Subject / keywords' },
  { key: 'description', label: 'Description' },
  { key: 'collection', label: 'Collection' },
  { key: 'identifier', label: 'Identifier' },
];

function clause(field: string, value: string): string | null {
  const v = value.trim();
  if (!v) return null;
  // Quote multi-word values so the clause stays one term, matching IA query syntax.
  return /\s/.test(v) ? `${field}:(${v})` : `${field}:${v}`;
}

export default function AdvancedSearchPage() {
  const router = useRouter();
  const [terms, setTerms] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [mediatype, setMediatype] = useState('');
  const [rows, setRows] = useState('50');
  const [sort, setSort] = useState('');

  const setField = (k: string, v: string) => setFields((f) => ({ ...f, [k]: v }));

  // Live IA/Solr `q`, joined by AND. `*:*` when nothing is specified (match all).
  const q = useMemo(() => {
    const parts: string[] = [];
    if (terms.trim()) parts.push(`(${terms.trim()})`);
    for (const f of FIELDS) {
      const c = clause(f.key, fields[f.key] ?? '');
      if (c) parts.push(c);
    }
    if (mediatype) parts.push(`mediatype:${mediatype}`);
    return parts.join(' AND ') || '*:*';
  }, [terms, fields, mediatype]);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    // Submit the parts the v1 results page/API honor: free text + mediatype. Field values are
    // folded into the free-text query so they still contribute to matching.
    const freeText = [terms, ...FIELDS.map((f) => fields[f.key] ?? '')]
      .map((s) => s.trim())
      .filter(Boolean)
      .join(' ');
    const params = new URLSearchParams();
    if (freeText) params.set('query', freeText);
    if (mediatype) params.set('mediatype', mediatype);
    if (sort) params.set('sort', sort);
    router.push(`/search${params.toString() ? `?${params.toString()}` : ''}`);
  }

  return (
    <main className="content">
      <div className="container adv-wrap">
        <h1 className="adv-title">Advanced Search</h1>
        <p className="adv-lead">
          Build a precise search over this archive&rsquo;s items, field by field.
        </p>

        <form className="form-card adv-form" onSubmit={submit}>
          <label>
            All of these words
            <input type="text" value={terms} onChange={(e) => setTerms(e.target.value)} autoFocus />
          </label>

          {FIELDS.map((f) => (
            <label key={f.key}>
              {f.label}
              <input
                type="text"
                value={fields[f.key] ?? ''}
                onChange={(e) => setField(f.key, e.target.value)}
              />
            </label>
          ))}

          <div className="form-row">
            <label>
              Media type
              <select value={mediatype} onChange={(e) => setMediatype(e.target.value)}>
                <option value="">Any</option>
                {MEDIA_TYPES.filter((m) => m.key !== 'collection').map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Results
              <select value={rows} onChange={(e) => setRows(e.target.value)}>
                {['25', '50', '100', '250'].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Sort by
              <select value={sort} onChange={(e) => setSort(e.target.value)}>
                <option value="">Relevance</option>
                <option value="-downloads">Most downloaded</option>
                <option value="-publicdate">Date added (newest)</option>
                <option value="publicdate">Date added (oldest)</option>
              </select>
            </label>
          </div>

          <div className="adv-preview">
            <span className="adv-preview-label">Query</span>
            <code>{`q=${q}${sort ? `  sort=${sort}` : ''}  rows=${rows}`}</code>
          </div>

          <div className="form-actions">
            <button type="submit" className="btn btn-primary">
              <SearchIcon width={16} height={16} aria-hidden /> Search
            </button>
          </div>

          <p className="adv-note">
            Results currently match your words and the media type. The other fields and the sort
            order are not applied yet.
          </p>
        </form>
      </div>
    </main>
  );
}
