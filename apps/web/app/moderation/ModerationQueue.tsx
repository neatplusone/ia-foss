'use client';
import { LocalTime } from '../components/LocalTime';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import type { ModerationAction, TakedownRow } from '../lib/moderation';

/**
 * Moderation queue (client island). Renders the OPEN reports (Uphold / Reject) and the UPHELD,
 * darkened items (Revert). Each button POSTs the chosen action to the same-origin, role-gated
 * `/api/moderation` route, then refreshes the server component so the queue reflects the new state.
 * All authorization is enforced server-side; this is only the operator affordance.
 */
export function ModerationQueue({ open, upheld }: { open: TakedownRow[]; upheld: TakedownRow[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');

  async function act(takedownId: string, action: ModerationAction) {
    setBusy(`${takedownId}:${action}`);
    setError('');
    try {
      const res = await fetch('/api/moderation', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ takedownId, action }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setError(data.error || 'That action could not be completed. Please try again.');
        return;
      }
      router.refresh();
    } catch {
      setError('That action could not be completed. Please try again.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="moderation">
      {error && (
        <p className="flag-error" role="alert">
          {error}
        </p>
      )}

      <section className="upload-card" style={{ marginTop: 18 }}>
        <h2>Open reports ({open.length})</h2>
        {open.length === 0 ? (
          <p className="upload-foot">No reports awaiting review.</p>
        ) : (
          <ul className="moderation-list">
            {open.map((t) => (
              <li key={t.id} className="moderation-row">
                <div className="moderation-meta">
                  <Link href={`/details/${encodeURIComponent(t.identifier)}`}>{t.identifier}</Link>
                  <span className="moderation-reason">{t.reason}</span>
                  <span className="moderation-date">
                    reported <LocalTime at={t.createdAt} />
                  </span>
                  {t.darkened && <span className="moderation-badge">currently darkened</span>}
                </div>
                <div className="moderation-actions">
                  <button
                    type="button"
                    className="btn"
                    disabled={busy !== null}
                    onClick={() => act(t.id, 'uphold')}
                  >
                    {busy === `${t.id}:uphold` ? 'Darkening…' : 'Uphold (darken)'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={busy !== null}
                    onClick={() => act(t.id, 'reject')}
                  >
                    {busy === `${t.id}:reject` ? 'Rejecting…' : 'Reject'}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="upload-card" style={{ marginTop: 18 }}>
        <h2>Darkened items ({upheld.length})</h2>
        {upheld.length === 0 ? (
          <p className="upload-foot">No items are currently darkened.</p>
        ) : (
          <ul className="moderation-list">
            {upheld.map((t) => (
              <li key={t.id} className="moderation-row">
                <div className="moderation-meta">
                  <span className="moderation-id">{t.identifier}</span>
                  <span className="moderation-reason">{t.reason}</span>
                  <span className="moderation-date">upheld — serving 451</span>
                </div>
                <div className="moderation-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={busy !== null}
                    onClick={() => act(t.id, 'revert')}
                  >
                    {busy === `${t.id}:revert` ? 'Reverting…' : 'Revert (un-darken)'}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
