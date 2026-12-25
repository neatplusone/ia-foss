'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { KINDS, STATES, VISIBILITIES } from '../../lib/admin-items-filter';
import { AccountPicker, CollectionPicker } from './ItemsTable';

export interface FilterValues {
  q: string;
  kind: string;
  from: string;
  to: string;
  vis: string;
  state: string;
  min: string;
  max: string;
  /** Carried along unchanged: the order of the list and the page size ('' = the ordinary one). */
  sort: string;
  dir: string;
  per: string;
}

/**
 * What the list is narrowed to. An ordinary form that leads to an address, so a filtered list can
 * be bookmarked, sent to someone, and stepped back from. The server reads the address strictly.
 */
export function ItemsFilters({
  values,
  uploader,
  collection,
  active,
}: {
  values: FilterValues;
  /** The account chosen: its id (or `none`) and how to name it. */
  uploader: { id: string; label: string } | null;
  collection: { identifier: string; title: string } | null;
  /** How many filters are in use. */
  active: number;
}) {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const [picking, setPicking] = useState<null | 'uploader' | 'collection'>(null);

  /** The form as it stands, with some parts changed → the address; empty parts are left out. */
  function go(over: Record<string, string> = {}) {
    const p = new URLSearchParams();
    if (form.current) {
      for (const [k, v] of new FormData(form.current)) {
        if (typeof v === 'string' && v.trim()) p.set(k, v.trim());
      }
    }
    for (const [k, v] of Object.entries(over)) {
      if (v) p.set(k, v);
      else p.delete(k);
    }
    const s = p.toString();
    setPicking(null);
    router.push(s ? `/admin/items?${s}` : '/admin/items');
  }

  return (
    <section className="upload-card">
      <h2>Show only</h2>
      <form
        ref={form}
        className="admin-filters"
        action="/admin/items"
        method="get"
        onSubmit={(e) => {
          e.preventDefault();
          go();
        }}
      >
        {uploader && <input type="hidden" name="uploader" value={uploader.id} />}
        {collection && <input type="hidden" name="collection" value={collection.identifier} />}
        {values.sort && <input type="hidden" name="sort" value={values.sort} />}
        {values.dir && <input type="hidden" name="dir" value={values.dir} />}
        {values.per && <input type="hidden" name="per" value={values.per} />}

        <label className="admin-filter-wide">
          <span>Title or address contains</span>
          <input type="search" name="q" defaultValue={values.q} maxLength={100} placeholder="Part of a title or of an item’s address" />
        </label>
        <label>
          <span>Kind</span>
          <select name="kind" defaultValue={values.kind}>
            <option value="">Every kind</option>
            {KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
            <optgroup label="Everything except">
              {KINDS.map((k) => (
                <option key={k.value} value={`-${k.value}`}>
                  Not {k.label.toLowerCase()}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        <label>
          <span>Who can see it</span>
          <select name="vis" defaultValue={values.vis}>
            <option value="">Any</option>
            {VISIBILITIES.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>State</span>
          <select name="state" defaultValue={values.state}>
            <option value="">Any</option>
            {STATES.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Added from</span>
          <input type="text" name="from" defaultValue={values.from} placeholder="YYYY-MM-DD" pattern="\d{4}-\d{2}-\d{2}" title="A day written YYYY-MM-DD" maxLength={10} inputMode="numeric" autoComplete="off" />
        </label>
        <label>
          <span>Added up to</span>
          <input type="text" name="to" defaultValue={values.to} placeholder="YYYY-MM-DD" pattern="\d{4}-\d{2}-\d{2}" title="A day written YYYY-MM-DD" maxLength={10} inputMode="numeric" autoComplete="off" />
        </label>
        <label>
          <span>At least (MB)</span>
          <input type="text" name="min" defaultValue={values.min} placeholder="0" pattern="\d{1,10}(\.\d{1,3})?" title="A size in megabytes, such as 250 or 0.5" maxLength={14} inputMode="decimal" autoComplete="off" />
        </label>
        <label>
          <span>At most (MB)</span>
          <input type="text" name="max" defaultValue={values.max} placeholder="No limit" pattern="\d{1,10}(\.\d{1,3})?" title="A size in megabytes, such as 250 or 0.5" maxLength={14} inputMode="decimal" autoComplete="off" />
        </label>

        <div className="admin-filter-wide">
          <span className="admin-filter-name">Uploaded by</span>
          <p className="admin-filter-choice">
            {uploader ? <b>{uploader.label}</b> : 'Anyone'}{' '}
            <button type="button" className="btn" onClick={() => setPicking(picking === 'uploader' ? null : 'uploader')}>
              {picking === 'uploader' ? 'Close' : 'Choose an account…'}
            </button>{' '}
            {uploader?.id !== 'none' && (
              <button type="button" className="btn" onClick={() => go({ uploader: 'none', page: '' })}>
                Items with no account
              </button>
            )}{' '}
            {uploader && (
              <button type="button" className="btn" onClick={() => go({ uploader: '', page: '' })}>
                Anyone
              </button>
            )}
          </p>
          {picking === 'uploader' && (
            <AccountPicker label="Show the items of this account" onlyReceiving={false} onPick={(a) => go({ uploader: a.id, page: '' })} />
          )}
        </div>

        <div className="admin-filter-wide">
          <span className="admin-filter-name">In the collection</span>
          <p className="admin-filter-choice">
            {collection ? (
              <b>
                {collection.title}
                {collection.title !== collection.identifier ? ` (${collection.identifier})` : ''}
              </b>
            ) : (
              'Any, or none'
            )}{' '}
            <button type="button" className="btn" onClick={() => setPicking(picking === 'collection' ? null : 'collection')}>
              {picking === 'collection' ? 'Close' : 'Choose a collection…'}
            </button>{' '}
            {collection && (
              <button type="button" className="btn" onClick={() => go({ collection: '', page: '' })}>
                Any collection
              </button>
            )}
          </p>
          {picking === 'collection' && <CollectionPicker onPick={(c) => go({ collection: c.identifier, page: '' })} />}
        </div>

        <p className="admin-filter-wide admin-filter-go">
          <button type="submit" className="btn btn-primary">
            Show
          </button>{' '}
          {active > 0 && <a href={`/admin/items${sortOnly(values)}`}>Clear filters</a>}
        </p>
      </form>
    </section>
  );
}

/** Clearing the filters keeps the order and the page size. */
function sortOnly(v: FilterValues): string {
  const p = new URLSearchParams();
  if (v.sort) p.set('sort', v.sort);
  if (v.dir) p.set('dir', v.dir);
  if (v.per) p.set('per', v.per);
  const s = p.toString();
  return s ? `?${s}` : '';
}
