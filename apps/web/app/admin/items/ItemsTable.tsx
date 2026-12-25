'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { AccountChoice, AdminItemRow, CollectionChoice, Refusal } from '../../lib/admin-items';
import type { SortColumn, SortLink } from '../../lib/admin-items-filter';
import { formatSize } from '../../lib/format-size';

const FAILED = 'That could not be done. Please try again.';
const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const listStyle = { listStyle: 'none', margin: '8px 0 0', padding: 0, maxWidth: 520 } as const;
const rowButton = { display: 'block', width: '100%', textAlign: 'left', marginBottom: 4 } as const;

/** Type part of a name; the server answers with at most a screenful to choose from. */
function useChoices<T>(url: string, key: 'accounts' | 'collections', q: string): { list: T[]; loading: boolean; failed: boolean } {
  const [state, setState] = useState<{ list: T[]; loading: boolean; failed: boolean }>({ list: [], loading: true, failed: false });
  const latest = useRef(0);
  useEffect(() => {
    const mine = (latest.current += 1);
    setState((s) => ({ ...s, loading: true }));
    const timer = setTimeout(() => {
      fetch(`${url}?${new URLSearchParams({ q })}`, { cache: 'no-store' })
        .then(async (res) => {
          const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          if (mine !== latest.current) return;
          const list = res.ok && Array.isArray(data[key]) ? (data[key] as T[]) : [];
          setState({ list, loading: false, failed: !res.ok });
        })
        .catch(() => {
          if (mine === latest.current) setState({ list: [], loading: false, failed: true });
        });
    }, 200);
    return () => clearTimeout(timer);
  }, [url, key, q]);
  return state;
}

export function AccountPicker({
  onPick,
  label,
  onlyReceiving,
}: {
  onPick: (a: AccountChoice) => void;
  label: string;
  /** Accounts that cannot be given items are shown, but cannot be chosen. */
  onlyReceiving: boolean;
}) {
  const [q, setQ] = useState('');
  const { list, loading, failed } = useChoices<AccountChoice>('/api/admin/items/accounts', 'accounts', q);
  return (
    <div>
      <input
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Name, email or @address"
        aria-label={label}
        maxLength={100}
        autoComplete="off"
        style={{ width: '100%', maxWidth: 360 }}
      />
      {failed ? (
        <p className="flag-error" role="alert">
          The accounts could not be read just now.
        </p>
      ) : (
        <ul style={listStyle}>
          {list.map((a) => {
            const blocked = onlyReceiving && !a.canReceive;
            return (
              <li key={a.id}>
                <button type="button" className="btn" style={rowButton} disabled={blocked} onClick={() => onPick(a)}>
                  <b>{a.name || a.email}</b> · {a.email}
                  {a.handle ? ` · @${a.handle}` : ''}
                  {blocked ? ' — cannot upload yet, so it cannot be given items' : ''}
                </button>
              </li>
            );
          })}
          {!loading && list.length === 0 && <li className="webx-meta">No account matches.</li>}
          {list.length >= 20 && <li className="webx-meta">Type more to narrow this down.</li>}
        </ul>
      )}
    </div>
  );
}

export function CollectionPicker({ onPick }: { onPick: (c: CollectionChoice) => void }) {
  const [q, setQ] = useState('');
  const { list, loading, failed } = useChoices<CollectionChoice>('/api/admin/items/collections', 'collections', q);
  return (
    <div>
      <input
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Part of the collection’s title"
        aria-label="Find a collection"
        maxLength={100}
        autoComplete="off"
        style={{ width: '100%', maxWidth: 360 }}
      />
      {failed ? (
        <p className="flag-error" role="alert">
          The collections could not be read just now.
        </p>
      ) : (
        <ul style={listStyle}>
          {list.map((c) => (
            <li key={c.identifier}>
              <button type="button" className="btn" style={rowButton} onClick={() => onPick(c)}>
                <b>{c.title}</b>
                {c.title !== c.identifier ? ` · ${c.identifier}` : ''}
              </button>
            </li>
          ))}
          {!loading && list.length === 0 && <li className="webx-meta">No collection matches.</li>}
          {list.length >= 30 && <li className="webx-meta">Type more to narrow this down.</li>}
        </ul>
      )}
    </div>
  );
}

/** A column heading that orders the list: a link, so it works like any other address. */
function SortHeading({ label, link }: { label: string; link: SortLink }) {
  const arrow = link.order === 'ascending' ? '▲' : link.order === 'descending' ? '▼' : '';
  return (
    <th scope="col" aria-sort={link.order}>
      <Link className="admin-sort" href={link.href} title={arrow ? 'Turn the order round' : `Order by ${label.toLowerCase()}`}>
        {label}
        {arrow && <span aria-hidden="true"> {arrow}</span>}
      </Link>
    </th>
  );
}

type Panel = null | 'move' | 'add' | 'remove' | 'delete';
type Summary = { good: boolean; text: string; refused: Refusal[]; refusedIntro: string };

/**
 * The items table with its two bulk actions. What is offered here only mirrors the rules; the
 * server applies them again when a change is made.
 */
export function ItemsTable({
  rows,
  sort,
  me,
  max,
  limit,
}: {
  rows: AdminItemRow[];
  /** Where each heading leads, and the order the list is in now. */
  sort: Record<SortColumn, SortLink>;
  me: string;
  /** Most items one action may change. */
  max: number;
  /** The upload limit per account, ready to show; empty when there is none. */
  limit: string;
}) {
  const router = useRouter();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [panel, setPanel] = useState<Panel>(null);
  const [toAccount, setToAccount] = useState<AccountChoice | null>(null);
  const [toCollection, setToCollection] = useState<CollectionChoice | null>(null);
  const [busy, setBusy] = useState(false);
  const [summary, setSummary] = useState<Summary | null>(null);

  // A new page of rows (after a change, or another filter): what was ticked no longer applies.
  const pageKey = rows.map((r) => `${r.identifier}:${r.ownerId ?? ''}`).join('|');
  useEffect(() => {
    setPicked(new Set());
    setPanel(null);
  }, [pageKey]);

  const chosen = useMemo(() => rows.filter((r) => picked.has(r.identifier)), [rows, picked]);
  const titles = useMemo(() => new Map(rows.map((r) => [r.identifier, r.title])), [rows]);
  const bytes = chosen.reduce((sum, r) => sum + r.bytes, 0);
  const collectionsChosen = chosen.filter((r) => r.isCollection).length;
  const owners = [...new Map(chosen.map((r) => [r.ownerId ?? '', r])).values()];
  const from =
    owners.length === 1
      ? owners[0]!.ownerId
        ? `${owners[0]!.ownerName || owners[0]!.ownerEmail} (${owners[0]!.ownerEmail})`
        : 'no account'
      : `${owners.length} different accounts`;
  const inCollections = [...new Set(chosen.flatMap((r) => r.collections))].sort();
  const tooMany = chosen.length > max;

  const open = (p: Panel) => {
    setPanel(p);
    setToAccount(null);
    setToCollection(null);
    setSummary(null);
  };
  const toggle = (id: string, on: boolean) =>
    setPicked((old) => {
      const next = new Set(old);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  async function send(url: string, body: Record<string, unknown>): Promise<{ ok: boolean; data: Record<string, unknown> }> {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return { ok: res.ok && data.ok === true, data };
    } catch {
      return { ok: false, data: {} };
    }
  }
  const refusedOf = (data: Record<string, unknown>) => (Array.isArray(data.refused) ? (data.refused as Refusal[]) : []);

  async function move() {
    if (!toAccount) return;
    setBusy(true);
    const { ok, data } = await send('/api/admin/items/transfer', {
      toUserId: toAccount.id,
      items: chosen.map((r) => ({ identifier: r.identifier, ownerId: r.ownerId })),
    });
    setBusy(false);
    if (ok) {
      const n = typeof data.moved === 'number' ? data.moved : chosen.length;
      setSummary({ good: true, text: `Moved ${plural(n, 'item', 'items')} (${String(data.size ?? '')}) to ${toAccount.email}.`, refused: [], refusedIntro: '' });
      setPanel(null);
    } else {
      setSummary({
        good: false,
        text: typeof data.error === 'string' ? data.error : FAILED,
        refused: refusedOf(data),
        refusedIntro: 'Untick these, or wait, and try again:',
      });
    }
    router.refresh();
  }

  async function deleteChosen() {
    setBusy(true);
    const { ok, data } = await send('/api/items/delete', { identifiers: chosen.map((r) => r.identifier) });
    setBusy(false);
    if (ok) {
      const n = typeof data.deleted === 'number' ? data.deleted : chosen.length;
      setSummary({ good: true, text: `Deleted ${plural(n, 'item', 'items')} (${String(data.size ?? '')}).`, refused: [], refusedIntro: '' });
      setPicked(new Set());
      setPanel(null);
    } else {
      setSummary({
        good: false,
        text: typeof data.error === 'string' ? data.error : FAILED,
        refused: refusedOf(data),
        refusedIntro: 'Untick these and try again:',
      });
    }
    router.refresh();
  }

  async function changeCollection(action: 'add' | 'remove') {
    if (!toCollection) return;
    setBusy(true);
    const { ok, data } = await send('/api/admin/items/collection', {
      collection: toCollection.identifier,
      action,
      identifiers: chosen.map((r) => r.identifier),
    });
    setBusy(false);
    if (ok) {
      const changed = typeof data.changed === 'number' ? data.changed : 0;
      const unchanged = typeof data.unchanged === 'number' ? data.unchanged : 0;
      const title = typeof data.title === 'string' ? data.title : toCollection.title;
      const refused = refusedOf(data);
      const did = action === 'add' ? `Added ${plural(changed, 'item', 'items')} to “${title}”.` : `Took ${plural(changed, 'item', 'items')} out of “${title}”.`;
      const same = unchanged > 0 ? ` ${plural(unchanged, 'was', 'were')} ${action === 'add' ? 'already in it' : 'not in it'}.` : '';
      setSummary({
        good: refused.length === 0,
        text: did + same,
        refused,
        refusedIntro: `${plural(refused.length, 'item was', 'items were')} left as ${refused.length === 1 ? 'it was' : 'they were'}:`,
      });
      setPanel(null);
    } else {
      setSummary({ good: false, text: typeof data.error === 'string' ? data.error : FAILED, refused: [], refusedIntro: '' });
    }
    router.refresh();
  }

  const allTicked = rows.length > 0 && rows.every((r) => picked.has(r.identifier));

  return (
    <>
      {summary && (
        <div className={summary.good ? 'notice' : 'flag-error'} role={summary.good ? 'status' : 'alert'}>
          <p style={{ margin: 0 }}>{summary.text}</p>
          {summary.refused.length > 0 && (
            <>
              <p style={{ margin: '8px 0 4px' }}>{summary.refusedIntro}</p>
              <ul style={{ margin: 0, paddingLeft: 18 }}>
                {summary.refused.map((r) => (
                  <li key={r.identifier}>
                    <a href={`/details/${encodeURIComponent(r.identifier)}`}>{titles.get(r.identifier) ?? r.identifier}</a> — {r.reason}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}

      <section className="upload-card">
        <p style={{ margin: 0 }}>
          {chosen.length === 0 ? (
            'Tick the items you want to change.'
          ) : (
            <>
              <b>{plural(chosen.length, 'item', 'items')}</b> chosen, {formatSize(bytes)}.
            </>
          )}{' '}
          <button type="button" className="btn" disabled={chosen.length === 0 || busy} onClick={() => open('move')}>
            Move to another account…
          </button>{' '}
          <button type="button" className="btn" disabled={chosen.length === 0 || busy} onClick={() => open('add')}>
            Add to a collection…
          </button>{' '}
          <button type="button" className="btn" disabled={chosen.length === 0 || busy || inCollections.length === 0} onClick={() => open('remove')}>
            Take out of a collection…
          </button>{' '}
          <button type="button" className="btn" disabled={chosen.length === 0 || busy} onClick={() => open('delete')}>
            Delete…
          </button>
        </p>
        {tooMany && (
          <p className="flag-error" role="alert">
            At most {max} items can be changed at a time. Untick some.
          </p>
        )}

        {panel === 'move' && !tooMany && chosen.length > 0 && (
          <div style={{ marginTop: 12 }}>
            <h2>Move to another account</h2>
            {!toAccount ? (
              <>
                <p className="acct-note">Which account should have {chosen.length === 1 ? 'this item' : 'these items'}?</p>
                <AccountPicker label="Account to move the items to" onlyReceiving onPick={setToAccount} />
              </>
            ) : (
              <>
                <p>
                  Move <b>{plural(chosen.length, 'item', 'items')}</b> ({formatSize(bytes)}) from <b>{from}</b> to{' '}
                  <b>
                    {toAccount.name || toAccount.email} ({toAccount.email})
                  </b>
                  {toAccount.id === me ? ', which is you' : ''}?
                </p>
                <p className="acct-note">
                  {chosen.length === 1 ? 'It' : 'They'} will be shown as uploaded by that account, which can then edit and delete{' '}
                  {chosen.length === 1 ? 'it' : 'them'}, and {chosen.length === 1 ? 'its' : 'their'} size will count as that account’s
                  uploads{limit ? ` (each account may upload up to ${limit})` : ''}. Favourites, reviews and view counts stay. Either
                  everything chosen is moved, or nothing is. To undo, move {chosen.length === 1 ? 'it' : 'them'} back.
                </p>
                {collectionsChosen > 0 && (
                  <p className="acct-note">
                    {plural(collectionsChosen, 'of the chosen items is a collection', 'of the chosen items are collections')}. That
                    account will also decide what goes into {collectionsChosen === 1 ? 'it' : 'them'} from now on; the account that has{' '}
                    {collectionsChosen === 1 ? 'it' : 'them'} today will no longer be able to add items. What is already in{' '}
                    {collectionsChosen === 1 ? 'it' : 'them'} stays.
                  </p>
                )}
                <p style={{ marginBottom: 0 }}>
                  <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void move()}>
                    {busy ? 'Moving…' : `Move ${plural(chosen.length, 'item', 'items')}`}
                  </button>{' '}
                  <button type="button" className="btn" disabled={busy} onClick={() => setToAccount(null)}>
                    Choose another account
                  </button>
                </p>
              </>
            )}
            <p style={{ marginBottom: 0 }}>
              <button type="button" className="btn" disabled={busy} onClick={() => setPanel(null)}>
                Cancel
              </button>
            </p>
          </div>
        )}

        {panel === 'delete' && !tooMany && chosen.length > 0 && (
          <div style={{ marginTop: 12 }}>
            <h2>Delete for good</h2>
            <p>
              Delete <b>{plural(chosen.length, 'item', 'items')}</b> ({formatSize(bytes)}) of <b>{from}</b>?
            </p>
            <p className="acct-note">
              {chosen.length === 1 ? 'It' : 'They'} will be gone with all {chosen.length === 1 ? 'its' : 'their'} files, favourites and
              reviews, and the space is given back to the account. This cannot be undone. Either everything chosen is deleted, or
              nothing is. To hide an item without deleting it, make it private on its Manage page instead.
            </p>
            <p style={{ marginBottom: 0 }}>
              <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void deleteChosen()}>
                {busy ? 'Deleting…' : `Delete ${plural(chosen.length, 'item', 'items')}`}
              </button>{' '}
              <button type="button" className="btn" disabled={busy} onClick={() => setPanel(null)}>
                Cancel
              </button>
            </p>
          </div>
        )}

        {panel === 'add' && !tooMany && chosen.length > 0 && (
          <div style={{ marginTop: 12 }}>
            <h2>Add to a collection</h2>
            {!toCollection ? (
              <>
                <p className="acct-note">
                  The items stay with whoever uploaded them, and keep the collections they are already in.
                </p>
                <CollectionPicker onPick={setToCollection} />
              </>
            ) : (
              <>
                <p>
                  Add <b>{plural(chosen.length, 'item', 'items')}</b> to <b>“{toCollection.title}”</b>?
                </p>
                <p style={{ marginBottom: 0 }}>
                  <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void changeCollection('add')}>
                    {busy ? 'Adding…' : `Add ${plural(chosen.length, 'item', 'items')}`}
                  </button>{' '}
                  <button type="button" className="btn" disabled={busy} onClick={() => setToCollection(null)}>
                    Choose another collection
                  </button>
                </p>
              </>
            )}
            <p style={{ marginBottom: 0 }}>
              <button type="button" className="btn" disabled={busy} onClick={() => setPanel(null)}>
                Cancel
              </button>
            </p>
          </div>
        )}

        {panel === 'remove' && !tooMany && chosen.length > 0 && (
          <div style={{ marginTop: 12 }}>
            <h2>Take out of a collection</h2>
            {!toCollection ? (
              <>
                <p className="acct-note">The collections the chosen items are in:</p>
                <ul style={listStyle}>
                  {inCollections.map((c) => (
                    <li key={c}>
                      <button type="button" className="btn" style={rowButton} onClick={() => setToCollection({ identifier: c, title: c })}>
                        {c}
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <>
                <p>
                  Take <b>{plural(chosen.length, 'item', 'items')}</b> out of <b>“{toCollection.title}”</b>? Items that are
                  not in it are left as they are.
                </p>
                <p style={{ marginBottom: 0 }}>
                  <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void changeCollection('remove')}>
                    {busy ? 'Taking out…' : 'Take out'}
                  </button>{' '}
                  <button type="button" className="btn" disabled={busy} onClick={() => setToCollection(null)}>
                    Choose another collection
                  </button>
                </p>
              </>
            )}
            <p style={{ marginBottom: 0 }}>
              <button type="button" className="btn" disabled={busy} onClick={() => setPanel(null)}>
                Cancel
              </button>
            </p>
          </div>
        )}
      </section>

      <div className="saves-scroll">
        <table className="meta-table saves-table">
          <thead>
            <tr>
              <th scope="col" style={{ width: 28 }}>
                <input
                  type="checkbox"
                  aria-label="Tick every item on this page"
                  checked={allTicked}
                  disabled={busy}
                  onChange={(e) => setPicked(e.target.checked ? new Set(rows.map((r) => r.identifier)) : new Set())}
                />
              </th>
              <SortHeading label="Item" link={sort.title} />
              <SortHeading label="Uploaded by" link={sort.uploader} />
              <SortHeading label="Kind" link={sort.kind} />
              <SortHeading label="Size" link={sort.size} />
              <SortHeading label="Added" link={sort.added} />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.identifier}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={`Choose ${r.title}`}
                    checked={picked.has(r.identifier)}
                    disabled={busy}
                    onChange={(e) => toggle(r.identifier, e.target.checked)}
                  />
                </td>
                <td className="saves-url">
                  <a href={`/details/${encodeURIComponent(r.identifier)}`}>{r.title}</a>
                  {r.note ? <span className="webx-meta"> · {r.note}</span> : null}
                  {r.collections.length > 0 && (
                    <div className="webx-meta">
                      In:{' '}
                      {r.collections.map((c, n) => (
                        <span key={c}>
                          {n > 0 ? ', ' : ''}
                          <a href={`/admin/items?${new URLSearchParams({ collection: c })}`} title="Show only the items in this collection">
                            {c}
                          </a>
                        </span>
                      ))}
                    </div>
                  )}
                </td>
                <td>
                  {r.ownerId ? (
                    <>
                      <a href={`/admin/items?${new URLSearchParams({ uploader: r.ownerId })}`}>{r.ownerName || r.ownerEmail}</a>
                      {r.ownerId === me ? ' (you)' : ''}
                      <div className="webx-meta">{r.ownerEmail}</div>
                    </>
                  ) : (
                    <span className="webx-meta">No account</span>
                  )}
                </td>
                <td className="saves-when">{r.kind}</td>
                <td className="saves-when">{r.size}</td>
                <td className="saves-when">{r.added}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
