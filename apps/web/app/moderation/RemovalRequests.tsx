'use client';
import { LocalTime } from '../components/LocalTime';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { RemovalRow } from '../lib/removal-requests';

const RELATION: Record<string, string> = {
  owner: 'says they own or run the site',
  about_me: 'says the page shows personal information about them',
  other: 'another reason',
};

/**
 * Requests from the public to stop showing saved pages (client island on the moderation page).
 * Nothing here hides anything by itself: "Use for a rule" copies the request into the rules form
 * below, where the rule is made deliberately; then the request is marked accepted or declined.
 */
export function RemovalRequests({
  open,
  decided,
  mail = false,
}: {
  open: RemovalRow[];
  decided: RemovalRow[];
  mail?: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [sure, setSure] = useState(false);

  async function declineAll() {
    setBusy('all');
    setError('');
    try {
      const res = await fetch('/api/removal-request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ declineAll: true }),
      });
      if (!res.ok) setError('That could not be done. Please try again.');
      setSure(false);
      router.refresh();
    } catch {
      setError('That could not be done. Please try again.');
    } finally {
      setBusy('');
    }
  }

  async function decide(id: string, decision: 'accepted' | 'declined') {
    setBusy(id);
    setError('');
    try {
      const res = await fetch('/api/removal-request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decide: id, decision }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) setError(data.error || 'That could not be done. Please try again.');
      router.refresh();
    } catch {
      setError('That could not be done. Please try again.');
    } finally {
      setBusy('');
    }
  }

  function useForRule(r: RemovalRow) {
    // The rules form is on another tab: leave the details for it in this browser tab's own
    // storage (never in the address, which ends up in history and logs), then go there.
    const detail = {
      address: r.address,
      scope: r.extent === 'site' ? 'site' : 'page',
      reason: `Requested through the form on ${r.created.slice(0, 10)} (${RELATION[r.relation] ?? r.relation})${r.contact ? `, contact ${r.contact}` : ''}: ${r.reason}`.slice(0, 2000),
    };
    try {
      window.sessionStorage.setItem('webx-prefill', JSON.stringify(detail));
    } catch {
      /* storage blocked: the form simply opens empty */
    }
    window.location.assign('/moderation?tab=rules');
  }

  return (
    <section className="upload-card" style={{ marginTop: 18 }}>
      <h2>Requests to remove saved pages ({open.length})</h2>
      <p>
        Sent by visitors through the removal request form. A request hides nothing by itself. Read
        it, make a rule below if it is justified, then mark it here.{' '}
        {mail
          ? 'When you mark a request that came with an email address, that person is told by email.'
          : 'This archive cannot send email, so nobody is told automatically: write to the person yourself if they left an address.'}{' '}
        Requests are deleted 90 days after they are marked.
      </p>
      {open.length > 5 &&
        (sure ? (
          <p>
            Decline all {open.length} waiting requests? Nobody is emailed.{' '}
            <button type="button" className="btn" disabled={busy !== ''} onClick={declineAll}>
              Yes, decline them all
            </button>{' '}
            <button type="button" className="btn-ghost" onClick={() => setSure(false)}>
              Cancel
            </button>
          </p>
        ) : (
          <p>
            <button type="button" className="btn-ghost" onClick={() => setSure(true)}>
              Decline all waiting requests…
            </button>
          </p>
        ))}
      {error && (
        <p className="flag-error" role="alert">
          {error}
        </p>
      )}
      {open.length === 0 ? (
        <p className="notice">No requests are waiting.</p>
      ) : (
        <ul className="webx-list">
          {open.map((r) => (
            <li key={r.id}>
              <div>
                <b className="webx-address">{r.address}</b>{' '}
                <span className="webx-tag">{r.extent === 'site' ? 'The whole site' : 'Only this address'}</span>
                <div className="webx-reason">{r.reason}</div>
                <div className="webx-meta">
                  <LocalTime at={r.created} /> · {RELATION[r.relation] ?? r.relation}
                  {r.contact ? ` · ${r.contact}` : ' · no contact given'} ·{' '}
                  <a href={`/web/*/${r.address.replace(/^https?:\/\//i, '').replace(/#/g, '%23')}`}>see what is saved</a>
                </div>
              </div>
              <div className="webx-actions">
                <button type="button" className="btn" onClick={() => useForRule(r)}>
                  Use for a rule
                </button>
                <button type="button" className="btn" disabled={busy !== ''} onClick={() => decide(r.id, 'accepted')}>
                  Mark accepted
                </button>
                <button type="button" className="btn" disabled={busy !== ''} onClick={() => decide(r.id, 'declined')}>
                  Decline
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {decided.length > 0 && (
        <details className="webx-lifted">
          <summary>Dealt with ({decided.length} most recent)</summary>
          <ul className="webx-list">
            {decided.map((r) => (
              <li key={r.id}>
                <div>
                  <b className="webx-address">{r.address}</b>{' '}
                  <span className="webx-tag">{r.status === 'accepted' ? 'Accepted' : 'Declined'}</span>
                  <div className="webx-reason">{r.reason}</div>
                  <div className="webx-meta">
                    <LocalTime at={r.created} />
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
