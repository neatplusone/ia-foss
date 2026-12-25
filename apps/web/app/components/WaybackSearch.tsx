'use client';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { SearchIcon } from './icons';

/** The Wayback hero search. Submitting routes to the URL's capture list (CDX query, wired to
 *  the WEB engine). When browsing a URL's captures the field is pre-filled with that URL
 *  (archive.org parity), so it's ready to edit. */
export function WaybackSearch({ initial = '' }: { initial?: string }) {
  const router = useRouter();
  const [value, setValue] = useState(initial);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    // Wayback-style path: /web/*/{url} lists all captures of a URL (the leading `*`
    // is the timestamp wildcard = any time). Strip the scheme like archive.org does.
    const q = value.trim().replace(/^https?:\/\//i, '');
    if (!q) return;
    router.push(`/web/*/${q}`);
  }

  return (
    <form className="search-pill" onSubmit={submit} role="search">
      <SearchIcon />
      <input
        type="text"
        name="url"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder="Enter a web address, e.g. example.com"
        aria-label="Enter a URL to find archived captures"
        autoComplete="off"
      />
      <button type="submit" aria-label="Search the Wayback archive">
        <SearchIcon />
      </button>
    </form>
  );
}
