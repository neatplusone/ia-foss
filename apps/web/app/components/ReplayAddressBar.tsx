'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';

/** The editable URL field + Go in the replay banner (archive.org parity). Submitting looks the
 *  entered URL up in the archive — routes to its capture calendar (the capture-list view for that
 *  URL). Pre-filled with the URL currently being replayed, scheme and all, as archive.org shows it. */
export function ReplayAddressBar({ initial = '' }: { initial?: string }) {
  const router = useRouter();
  const [value, setValue] = useState(initial);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const q = value.trim().replace(/^https?:\/\//i, '');
    if (!q) return;
    router.push(`/web/*/${q}`);
  }

  return (
    <form className="wb-rb-form" onSubmit={submit} role="search">
      <input
        className="wb-rb-input"
        type="text"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        aria-label="URL to look up in the web archive"
        spellCheck={false}
        autoComplete="off"
      />
      <button className="wb-rb-go" type="submit">
        Go
      </button>
    </form>
  );
}
