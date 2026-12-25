'use client';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { SearchIcon } from './icons';

/** Header search: the magnifier expands an inline input in place; submitting goes to
 *  the search results page. Collapsed by default so the header stays compact. The header owns
 *  whether it is open: on a phone it makes room for it (see `.site-header.searching`). */
export function HeaderSearch({
  open,
  setOpen,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  const router = useRouter();
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  function submit(e?: React.FormEvent) {
    e?.preventDefault();
    const q = query.trim();
    if (!q) {
      inputRef.current?.focus();
      return;
    }
    router.push(`/search?query=${encodeURIComponent(q)}`);
    setOpen(false);
  }

  function onIconClick() {
    if (open) {
      submit();
    } else {
      setOpen(true);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }

  return (
    <form className={`header-search${open ? ' open' : ''}`} onSubmit={submit} role="search">
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setOpen(false);
        }}
        placeholder="Search"
        aria-label="Search the archive"
        aria-hidden={!open}
        tabIndex={open ? 0 : -1}
        autoComplete="off"
      />
      <button
        type="button"
        className="icon-btn"
        aria-label={open ? 'Submit search' : 'Open search'}
        aria-expanded={open}
        onClick={onIconClick}
      >
        <SearchIcon />
      </button>
    </form>
  );
}
