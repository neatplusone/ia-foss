'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

/**
 * "Require sign-in to download" switch for one owned item (`POST /api/items/access`). The server
 * re-checks ownership and the engine enforces the result; this is only the control.
 */
export function AccessControl({ identifier, restricted }: { identifier: string; restricted: boolean }) {
  const router = useRouter();
  const [on, setOn] = useState(restricted);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  async function toggle(next: boolean) {
    if (busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const res = await fetch('/api/items/access', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier, restricted: next }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        setError(data.error || `Could not change this setting (HTTP ${res.status}).`);
        return;
      }
      setOn(next);
      setMessage(
        next
          ? 'Sign-in is now required to view or download this item\u2019s files.'
          : 'Anyone can now view and download this item\u2019s files.',
      );
      router.refresh();
    } catch {
      setError('Could not reach the server. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="owner-visibility">
      <label className="owner-switch">
        <input
          type="checkbox"
          role="switch"
          checked={on}
          disabled={busy}
          onChange={(e) => toggle(e.target.checked)}
        />
        <span>Require sign-in to view and download files</span>
      </label>
      <p className="owner-muted">
        The item stays listed and its page opens for everyone, but the viewer and the files are
        available to logged-in members only. To hide the whole item, make it unlisted or private above.
      </p>
      {error && (
        <p className="me-problem" role="alert">
          {error}
        </p>
      )}
      {message && (
        <p className="me-saved" role="status">
          {message}
        </p>
      )}
    </div>
  );
}
