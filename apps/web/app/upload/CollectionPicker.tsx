'use client';

import { useId, useMemo, useRef, useState } from 'react';
import { CircleX } from 'lucide-react';

export interface CollectionChoice {
  identifier: string;
  title: string;
  /** Which heading it is listed under. */
  group: 'yours' | 'community' | 'other';
}

const GROUP_TITLE: Record<CollectionChoice['group'], string> = {
  yours: 'Your collections',
  community: 'Community collections',
  other: 'Other collections on this archive',
};

/** At most this many matches are listed; typing narrows them down. */
const SHOWN = 60;

/**
 * The Collection field as a search box over the collections this person may add an item to, with
 * the chosen ones shown above it. Typing filters by title or identifier; arrow keys and Enter pick.
 * A name that is not in the list can still be added by pressing Enter (the server says whether the
 * item may go there), so a collection made a moment ago in another tab is not out of reach.
 */
export function CollectionPicker({
  choices,
  values,
  onChange,
  placeholder,
}: {
  choices: readonly CollectionChoice[];
  values: string[];
  onChange: (values: string[]) => void;
  placeholder: string;
}) {
  const listId = useId();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  const chosen = values.map((v) => v.trim()).filter(Boolean);
  const byId = useMemo(() => new Map(choices.map((c) => [c.identifier, c])), [choices]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return choices
      .filter((c) => !chosen.includes(c.identifier))
      .filter((c) => !q || c.title.toLowerCase().includes(q) || c.identifier.toLowerCase().includes(q))
      .slice(0, SHOWN);
  }, [choices, chosen, query]);
  const typed = query.trim();
  // A typed identifier not in the list is offered as the last row, so Enter can add it.
  const offerTyped = typed !== '' && !byId.has(typed) && !chosen.includes(typed) && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(typed);
  const rows = offerTyped ? matches.length + 1 : matches.length;

  function add(id: string) {
    if (!chosen.includes(id)) onChange([...chosen, id]);
    setQuery('');
    setActive(0);
    input.current?.focus();
  }

  function onKey(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setActive((a) => (rows === 0 ? 0 : (a + 1) % rows));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setOpen(true);
      setActive((a) => (rows === 0 ? 0 : (a - 1 + rows) % rows));
    } else if (e.key === 'Enter') {
      // Never submit the upload from this box.
      e.preventDefault();
      if (!open && !typed) return;
      if (active < matches.length) add(matches[active]!.identifier);
      else if (offerTyped) add(typed);
    } else if (e.key === 'Escape') {
      setOpen(false);
    } else if (e.key === 'Backspace' && query === '' && chosen.length > 0) {
      onChange(chosen.slice(0, -1));
    }
  }

  let lastGroup: string | null = null;
  const optionId = (i: number) => `${listId}-o${i}`;

  return (
    <div className="coll-pick">
      {chosen.length > 0 ? (
        <ul className="coll-pick-chosen" aria-label="Chosen collections">
          {chosen.map((id) => (
            <li key={id}>
              <span>
                {byId.get(id)?.title ?? id}
                {byId.get(id) && byId.get(id)!.title !== id ? <code>{id}</code> : null}
              </span>
              <button type="button" aria-label={`Take the item out of ${byId.get(id)?.title ?? id}`} onClick={() => onChange(chosen.filter((v) => v !== id))}>
                <CircleX size={14} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <input
        ref={input}
        type="text"
        role="combobox"
        aria-label="Search collections"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && rows > 0 ? optionId(Math.min(active, rows - 1)) : undefined}
        value={query}
        placeholder={chosen.length ? 'Add another collection…' : placeholder}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        // Late enough for a click on an option to land first.
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={onKey}
      />
      {open ? (
        <ul className="coll-pick-list" id={listId} role="listbox" aria-label="Collections">
          {matches.length === 0 && !offerTyped ? (
            <li className="coll-pick-none" role="presentation">
              {choices.length === 0 ? 'No collections to choose from yet.' : 'No collection matches.'}
            </li>
          ) : null}
          {matches.map((c, i) => {
            const head = c.group !== lastGroup ? GROUP_TITLE[c.group] : null;
            lastGroup = c.group;
            return [
              head ? (
                <li key={`h-${c.group}`} className="coll-pick-group" role="presentation">
                  {head}
                </li>
              ) : null,
              <li
                key={c.identifier}
                id={optionId(i)}
                role="option"
                aria-selected={i === active}
                data-active={i === active ? '' : undefined}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => add(c.identifier)}
              >
                <span>{c.title}</span>
                {c.title !== c.identifier ? <code>{c.identifier}</code> : null}
              </li>,
            ];
          })}
          {offerTyped ? (
            <li
              id={optionId(matches.length)}
              role="option"
              aria-selected={active === matches.length}
              data-active={active === matches.length ? '' : undefined}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(matches.length)}
              onClick={() => add(typed)}
            >
              <span>
                Use <code>{typed}</code>
              </span>
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}
