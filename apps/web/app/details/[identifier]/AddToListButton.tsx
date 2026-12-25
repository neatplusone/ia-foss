'use client';
/**
 * The archive.org-style "Add to list" button on /details — the FIRST action in the top-right cluster.
 * Rendered ONLY when the operator has lists enabled (the server decides; see page.tsx). It POSTs to
 * the same-origin `/api/list` route (never the ITEMS API cross-origin), so the session cookie stays
 * on APP_ORIGIN (CONTRACT §5). Mirrors FavoriteButton (optimistic toggle, 401 → login) and FlagButton
 * (click-to-open popover, Esc / click-outside to close, aria-expanded).
 *
 * Signed-out visitors get a plain login link (same affordance the server renders for the signed-out
 * Favorite), so an anonymous user can see the control but is sent to sign in before any write.
 *
 * `initialLists` (the user's lists + whether THIS item is already in each) is computed SERVER-SIDE in
 * page.tsx from the session userId — the client never learns of another user's lists, and every
 * mutation is re-checked for ownership on the server regardless of what this UI sends.
 */
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ListPlus } from 'lucide-react';

/** One row in the popover: a list the viewer owns + whether the current item is in it. */
export interface ListRow {
  id: string;
  title: string;
  inList: boolean;
}

export function AddToListButton({
  identifier,
  signedIn,
  initialLists,
}: {
  identifier: string;
  signedIn: boolean;
  initialLists: ListRow[];
}) {
  const [open, setOpen] = useState(false);
  const [lists, setLists] = useState<ListRow[]>(initialLists);
  // Per-list in-flight guard so a double-click can't fire two conflicting writes for one list.
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [newTitle, setNewTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);

  // Close on Escape or a click outside (same interaction contract as FlagButton).
  useEffect(() => {
    if (!open) return;
    function onDocClick(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false);
    }
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const loginHref = `/login?next=${encodeURIComponent(`/details/${identifier}`)}`;

  // Signed-out: no popover, just a prompt to log in (the write route would 401 anyway).
  if (!signedIn) {
    return (
      <Link className="item-action" href={loginHref} title="Log in to add this item to a list">
        <ListPlus size={18} aria-hidden />
        <span>Add to list</span>
      </Link>
    );
  }

  const setBusyFor = (id: string, on: boolean) =>
    setBusy((s) => {
      const next = new Set(s);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  // Toggle this item's membership of a list — optimistic, reverts on failure, 401 → login.
  async function toggle(listId: string) {
    if (busy.has(listId)) return;
    const row = lists.find((l) => l.id === listId);
    if (!row) return;
    const next = !row.inList;
    setLists((ls) => ls.map((l) => (l.id === listId ? { ...l, inList: next } : l)));
    setBusyFor(listId, true);
    setError('');
    try {
      const res = await fetch('/api/list', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: next ? 'add' : 'remove', listId, identifier }),
      });
      if (res.status === 401) {
        window.location.assign(loginHref);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { inList?: boolean };
      // Reconcile with the server's authoritative membership.
      if (typeof data.inList === 'boolean') {
        setLists((ls) => ls.map((l) => (l.id === listId ? { ...l, inList: data.inList! } : l)));
      }
    } catch {
      // Revert the optimistic flip.
      setLists((ls) => ls.map((l) => (l.id === listId ? { ...l, inList: !next } : l)));
      setError('Could not update that list. Please try again.');
    } finally {
      setBusyFor(listId, false);
    }
  }

  // Create a new list AND add the current item to it in one request (the route does both atomically).
  async function createAndAdd(e: React.FormEvent) {
    e.preventDefault();
    const title = newTitle.trim();
    if (!title || creating) return;
    setCreating(true);
    setError('');
    try {
      const res = await fetch('/api/list', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'create', title, identifier }),
      });
      if (res.status === 401) {
        window.location.assign(loginHref);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as {
        list?: { id: string; title: string };
        inList?: boolean;
      };
      if (data.list) {
        // Show the new list at the top, pre-checked (the item was just added to it).
        setLists((ls) => [
          { id: data.list!.id, title: data.list!.title, inList: data.inList ?? true },
          ...ls,
        ]);
        setNewTitle('');
      }
    } catch {
      setError('Could not create that list. Please try again.');
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="addlist-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`item-action${open ? ' addlist-open' : ''}`}
        onClick={() => {
          setOpen((o) => !o);
          setError('');
        }}
        aria-expanded={open}
        aria-haspopup="dialog"
        title="Add this item to a list"
      >
        <ListPlus size={18} aria-hidden />
        <span>Add to list</span>
      </button>

      {open && (
        <div className="addlist-pop" role="dialog" aria-label="Add this item to a list">
          <div className="addlist-pop-head">Add to a list</div>

          {lists.length > 0 ? (
            <ul className="addlist-lists">
              {lists.map((l) => (
                <li key={l.id}>
                  <label className={`addlist-check${l.inList ? ' is-checked' : ''}`}>
                    <input
                      type="checkbox"
                      checked={l.inList}
                      disabled={busy.has(l.id)}
                      onChange={() => toggle(l.id)}
                    />
                    <span className="addlist-label" title={l.title}>
                      {l.title}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          ) : (
            <p className="addlist-empty">You have no lists yet. Create one below.</p>
          )}

          <form className="addlist-create" onSubmit={createAndAdd}>
            <input
              type="text"
              className="addlist-input"
              placeholder="Create a new list…"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              maxLength={150}
              aria-label="New list title"
            />
            <button
              type="submit"
              className="addlist-create-btn"
              disabled={creating || newTitle.trim().length === 0}
            >
              {creating ? 'Creating…' : 'Create'}
            </button>
          </form>

          {error && (
            <p className="addlist-error" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
