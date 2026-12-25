'use client';

import { useEffect, useRef, useState } from 'react';
import { Flag } from 'lucide-react';
import { FLAG_REASONS, type FlagReason } from '../../lib/flag-reasons';

/**
 * Flag action (archive.org parity). The button opens a small "Flag this item for" popover listing
 * the fixed reasons; choosing one POSTs to the same-origin `/api/flag` route, which records a
 * moderation report (Takedown). Signed-out users are sent to log in (the route requires a session).
 * Purely client-side interaction, so it is its own `'use client'` island.
 */
export function FlagButton({ identifier }: { identifier: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<FlagReason | null>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);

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

  async function flag(reason: FlagReason) {
    setBusy(reason);
    setError('');
    try {
      const res = await fetch('/api/flag', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier, reason }),
      });
      if (res.status === 401) {
        window.location.assign(
          `/login?next=${encodeURIComponent(`/details/${identifier}`)}`,
        );
        return;
      }
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setError(data.error || 'Could not submit the flag. Please try again.');
        return;
      }
      setDone(true);
      window.setTimeout(() => setOpen(false), 1200);
    } catch {
      setError('Could not submit the flag. Please try again.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flag-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`item-action${open ? ' flag-open' : ''}`}
        onClick={() => {
          setOpen((o) => !o);
          setDone(false);
          setError('');
        }}
        aria-expanded={open}
        aria-haspopup="menu"
        title="Flag this item"
      >
        <Flag size={18} aria-hidden />
        <span>Flag</span>
      </button>

      {open && (
        <div className="flag-pop" role="menu" aria-label="Flag this item for">
          <div className="flag-pop-head">Flag this item for</div>
          {done ? (
            <p className="flag-thanks">Thanks — sent to moderators for review.</p>
          ) : (
            <ul className="flag-reasons">
              {FLAG_REASONS.map((reason) => (
                <li key={reason}>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={busy !== null}
                    onClick={() => flag(reason)}
                  >
                    {reason}
                    {busy === reason ? ' …' : ''}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {error && (
            <p className="flag-error" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
