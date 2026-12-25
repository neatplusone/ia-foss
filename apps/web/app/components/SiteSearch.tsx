'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { SearchIcon } from './icons';

/** Options in the dropdown next to the box, mirroring archive.org's selector: "All", then the
 *  media types, a "Text contents" scope, and "Web Sites" (the Wayback machine). "Advanced Search"
 *  is a separate link beside the box, as on archive.org — not an item in this list.
 *
 *  Each option carries how submitting should route:
 *   - media  → /search filtered by that mediatype
 *   - all    → /search across everything
 *   - text   → /search in text-contents scope
 *   - web    → the Wayback UI (/web) */
type Kind = 'all' | 'media' | 'text' | 'web';
interface Option {
  value: string;
  label: string;
  kind: Kind;
}

const OPTIONS: Option[] = [
  { value: 'all', label: 'All', kind: 'all' },
  { value: 'texts', label: 'Texts', kind: 'media' },
  { value: 'text', label: 'Text contents', kind: 'text' },
  { value: 'movies', label: 'Video', kind: 'media' },
  { value: 'audio', label: 'Audio', kind: 'media' },
  { value: 'software', label: 'Software', kind: 'media' },
  { value: 'image', label: 'Images', kind: 'media' },
  { value: 'data', label: 'Data', kind: 'media' },
  { value: 'collection', label: 'Collections', kind: 'media' },
  { value: 'web', label: 'Web Sites', kind: 'web' },
];

/** The archive.org-style "[scope ▾]  search  🔍" bar + Advanced Search link. */
export function SiteSearch({
  initialQuery = '',
  initialMediatype = '',
  initialScope = 'metadata',
}: {
  initialQuery?: string;
  initialMediatype?: string;
  initialScope?: 'metadata' | 'text';
}) {
  const router = useRouter();
  const [query, setQuery] = useState(initialQuery);
  // Reflect the active state: text scope > media filter > all.
  const initialValue =
    initialScope === 'text'
      ? 'text'
      : OPTIONS.some((o) => o.value === initialMediatype)
        ? initialMediatype
        : 'all';
  const [value, setValue] = useState(initialValue);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const q = query.trim();
    const opt = OPTIONS.find((o) => o.value === value) ?? OPTIONS[0]!;

    if (opt.kind === 'web') {
      router.push('/web');
      return;
    }

    const params = new URLSearchParams();
    if (q) params.set('query', q);
    if (opt.kind === 'media') params.set('mediatype', opt.value);
    if (opt.kind === 'text') params.set('scope', 'text');
    router.push(`/search${params.toString() ? `?${params.toString()}` : ''}`);
  }

  return (
    <div className="site-search-wrap">
      <form className="site-search" onSubmit={submit} role="search">
        <select
          aria-label="Search scope"
          className="scope"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        >
          {OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search"
          aria-label="Search the archive"
          autoComplete="off"
        />
        {query && (
          <button type="button" className="clear" aria-label="Clear" onClick={() => setQuery('')}>
            ×
          </button>
        )}
        <button type="submit" aria-label="Search">
          <SearchIcon width={18} height={18} />
        </button>
      </form>
      <Link href="/advancedsearch" className="adv-search-link">
        Advanced Search
      </Link>
    </div>
  );
}
