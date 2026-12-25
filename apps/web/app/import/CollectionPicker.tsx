'use client';
import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, Plus } from 'lucide-react';
import { identifierProblem, suggestIdentifier } from '../lib/collection-create';

export interface CollectionOption {
  identifier: string;
  title: string;
}
/** What the person chose: collections that exist, and new ones to be made when the import starts. */
export interface CollectionChoice {
  picked: string[];
  fresh: CollectionOption[];
}

/**
 * Choose the collections an import goes into. A field that opens a small panel: a search box with
 * a "+" beside it (type a name, press + to add it as a new collection), then the list with
 * checkboxes. Any number can be ticked, as an item can be in several collections. A new one is only
 * created when the import is started.
 */
export function CollectionPicker({
  options,
  value,
  onChange,
}: {
  options: readonly CollectionOption[];
  value: CollectionChoice;
  onChange: (next: CollectionChoice) => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [problem, setProblem] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    search.current?.focus();
    const away = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  const needle = q.trim().toLowerCase();
  const shown = options.filter(
    (o) => !needle || o.title.toLowerCase().includes(needle) || o.identifier.toLowerCase().includes(needle),
  );
  const names = [
    ...value.fresh.map((f) => f.title),
    ...value.picked.map((id) => options.find((o) => o.identifier === id)?.title ?? id),
  ];
  const summary =
    names.length === 0 ? 'None chosen' : names.length <= 2 ? names.join(', ') : `${names[0]}, ${names[1]} and ${names.length - 2} more`;

  function toggle(id: string) {
    const picked = value.picked.includes(id) ? value.picked.filter((p) => p !== id) : [...value.picked, id];
    onChange({ ...value, picked });
  }

  function addNew() {
    const t = q.trim();
    if (!t) return;
    const identifier = suggestIdentifier(t);
    if (identifierProblem(identifier)) return setProblem('Give the collection a name with at least three letters or digits.');
    const taken = options.find(
      (o) => o.identifier.toLowerCase() === identifier.toLowerCase() || o.title.toLowerCase() === t.toLowerCase(),
    );
    if (taken) {
      // It exists already: tick it instead of making a second one.
      if (!value.picked.includes(taken.identifier)) onChange({ ...value, picked: [...value.picked, taken.identifier] });
    } else if (!value.fresh.some((f) => f.identifier === identifier)) {
      onChange({ ...value, fresh: [...value.fresh, { identifier, title: t }] });
    }
    setQ('');
    setProblem('');
  }

  return (
    <div className="coll-pick" ref={box}>
      <span className="coll-pick-label" id={`${panelId}-label`}>
        Put into collections (optional)
      </span>
      <button
        type="button"
        className="coll-pick-field"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={panelId}
        aria-labelledby={`${panelId}-label ${panelId}-value`}
        onClick={() => setOpen((o) => !o)}
      >
        <span id={`${panelId}-value`} className={names.length ? undefined : 'coll-pick-empty'}>
          {summary}
        </span>
        <ChevronDown size={16} aria-hidden />
      </button>
      {open && (
        <div className="coll-pick-panel" id={panelId} role="dialog" aria-label="Choose collections">
          <div className="coll-pick-top">
            <input
              ref={search}
              type="search"
              value={q}
              maxLength={200}
              onChange={(e) => {
                setQ(e.target.value);
                setProblem('');
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault(); // never submit the import form from here
                if (shown.length === 1 && shown[0]) {
                  toggle(shown[0].identifier);
                  setQ('');
                } else if (shown.length === 0) addNew();
              }}
              placeholder="Search, or name a new collection"
              aria-label="Search collections, or name a new one"
            />
            <button
              type="button"
              className="coll-pick-add"
              onClick={addNew}
              disabled={!q.trim()}
              title="Add this name as a new collection"
              aria-label="Add this name as a new collection"
            >
              <Plus size={16} aria-hidden />
            </button>
          </div>
          {problem ? (
            <p className="form-error" role="alert">
              {problem}
            </p>
          ) : null}
          <ul className="coll-pick-list">
            {value.fresh.map((f) => (
              <li key={`new-${f.identifier}`}>
                <label>
                  <input
                    type="checkbox"
                    checked
                    onChange={() => onChange({ ...value, fresh: value.fresh.filter((x) => x.identifier !== f.identifier) })}
                  />
                  <span>
                    {f.title} <em>new, created when the import starts</em>
                  </span>
                </label>
              </li>
            ))}
            {shown.map((o) => (
              <li key={o.identifier}>
                <label>
                  <input type="checkbox" checked={value.picked.includes(o.identifier)} onChange={() => toggle(o.identifier)} />
                  <span>{o.title}</span>
                </label>
              </li>
            ))}
            {shown.length === 0 && needle && (
              <li className="coll-pick-none">No collection has that name. Press + to add it as a new one.</li>
            )}
          </ul>
          <p className="coll-pick-hint">The collections named on archive.org are kept either way.</p>
        </div>
      )}
    </div>
  );
}

/**
 * Create the new collections that were named, then return every chosen identifier. Called when the
 * import is started. Stops at the first one that cannot be made and says why.
 */
export async function settleCollections(
  choice: CollectionChoice,
): Promise<{ ok: true; identifiers: string[]; made: CollectionOption[] } | { ok: false; error: string; made: CollectionOption[] }> {
  const made: CollectionOption[] = [];
  for (const f of choice.fresh) {
    const form = new FormData();
    form.set('title', f.title);
    form.set('identifier', f.identifier);
    form.set('description', '');
    const res = await fetch('/api/collections', { method: 'POST', body: form }).catch(() => null);
    const data = res ? ((await res.json().catch(() => ({}))) as { ok?: boolean; error?: string }) : {};
    if (!res || !res.ok || !data.ok) {
      return { ok: false, made, error: `The collection "${f.title}" could not be created: ${data.error ?? 'please try again.'}` };
    }
    made.push(f);
  }
  return { ok: true, made, identifiers: [...choice.picked, ...choice.fresh.map((f) => f.identifier)] };
}
