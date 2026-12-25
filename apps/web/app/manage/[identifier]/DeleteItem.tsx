'use client';

import { useState } from 'react';

/**
 * Delete this item for good (archive.org's "Remove item"). Two steps, because there is no undo.
 * The server decides whether the viewer may (their own upload, or anyone's for owners and
 * administrators) and what cannot be deleted; this only asks and shows the answer.
 */
export function DeleteItem({ identifier, title, own, after }: { identifier: string; title: string; own: boolean; after: string }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function run() {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/items/delete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifiers: [identifier] }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (res.ok && data.ok) {
        // The item's pages are gone; go somewhere that still exists.
        window.location.assign(after);
        return;
      }
      setError(data.error || 'The item could not be deleted just now. Please try again in a moment.');
      setAsking(false);
    } catch {
      setError('Could not reach the server. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="owner-visibility">
      <p>
        Deleting removes the item with all its files, favourites and reviews
        {own ? ', and gives the space back to your account' : ', and gives the space back to the uploader’s account'}. This
        cannot be undone. To hide it instead, make it private above.
      </p>
      {!asking ? (
        <button type="button" className="me-save" data-tone="withdraw" onClick={() => setAsking(true)}>
          Delete item…
        </button>
      ) : (
        <div role="alertdialog" aria-label="Delete this item">
          <p>
            <strong>Delete “{title}” for good?</strong>
          </p>
          <button type="button" className="me-save" data-tone="withdraw" onClick={() => void run()} disabled={busy}>
            {busy ? 'Deleting…' : 'Yes, delete it'}
          </button>{' '}
          <button type="button" className="btn" onClick={() => setAsking(false)} disabled={busy}>
            Keep it
          </button>
        </div>
      )}
      {error && (
        <span className="me-problem" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
