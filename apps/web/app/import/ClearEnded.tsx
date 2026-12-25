'use client';

import { useState } from 'react';

/**
 * "Clear finished" under a list of imports: takes the ended ones off the list for good (running
 * and waiting ones stay). It asks once, in place, because the list cannot be brought back — what
 * the imports brought into the archive is not touched, and the button says so.
 */
export function ClearEnded({
  endpoint,
  ended,
  everyone,
  onCleared,
}: {
  /** e.g. `/api/import/jobs/clear` */
  endpoint: string;
  /** Ended imports in the list right now; the button is hidden when there are none. */
  ended: number;
  /** This person sees (and so clears) everyone's imports, not only their own. */
  everyone: boolean;
  onCleared: () => void | Promise<void>;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (ended === 0 && !error) return null;

  async function clear() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) setError(data.error ?? 'That did not work. Please try again.');
      else await onCleared();
    } catch {
      setError('That did not work. Please try again.');
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }

  if (!asking) {
    return (
      <span className="import-clear">
        <button type="button" className="acct-link" onClick={() => setAsking(true)}>
          Clear finished
        </button>
        {error && <span className="import-clear-error" role="alert">{error}</span>}
      </span>
    );
  }
  return (
    <span className="import-clear" role="group" aria-label="Clear finished imports">
      <span>
        Take {everyone ? 'everyone’s' : 'your'} finished imports off this list? Everything they
        brought in stays in the archive.
      </span>
      <button type="button" className="acct-link" disabled={busy} onClick={clear}>
        {busy ? 'Clearing…' : 'Yes, clear them'}
      </button>
      <button type="button" className="acct-link" disabled={busy} onClick={() => setAsking(false)}>
        Keep them
      </button>
    </span>
  );
}
