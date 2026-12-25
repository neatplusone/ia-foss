'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';

interface Linked {
  label: string | null;
  accessKeyEnd: string;
  since: string;
}

export function ArchiveOrgKeys({ linked, verified }: { linked: Linked | null; verified: boolean }) {
  const router = useRouter();
  const [access, setAccess] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sure, setSure] = useState(false);

  async function send(method: 'POST' | 'DELETE') {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/account/archive-org', {
        method,
        headers: { 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: JSON.stringify({ access, secret }) } : {}),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) setError(data.error || 'That did not work. Please try again.');
      else {
        setAccess('');
        setSecret('');
        setSure(false);
        router.refresh();
      }
    } catch {
      setError('That did not work. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  if (!verified) {
    return <p className="notice">Confirm your email address first; then you can add your archive.org keys here.</p>;
  }
  return (
    <section className="acct-section">
      <h2>Your archive.org keys</h2>
      {linked ? (
        <>
          <p>
            Connected to <b>{linked.label ?? 'an archive.org account'}</b> (access key ending in{' '}
            <code>{linked.accessKeyEnd}</code>) since {linked.since.slice(0, 10)}.
          </p>
          {sure ? (
            <p>
              Remove the keys from this archive? Items already on archive.org stay there.{' '}
              <button type="button" className="btn" disabled={busy} onClick={() => send('DELETE')}>
                Yes, remove them
              </button>{' '}
              <button type="button" className="btn-ghost" onClick={() => setSure(false)}>
                Cancel
              </button>
            </p>
          ) : (
            <p>
              <button type="button" className="btn" onClick={() => setSure(true)}>
                Remove the keys…
              </button>
            </p>
          )}
          <p className="acct-note">To use different keys, enter them below; they replace these.</p>
        </>
      ) : (
        <p>
          Not connected. Your keys are on archive.org at{' '}
          <a href="https://archive.org/account/s3.php" target="_blank" rel="noopener noreferrer">
            archive.org/account/s3.php
          </a>{' '}
          (log in there first).
        </p>
      )}
      <form
        className="form-card"
        onSubmit={(e) => {
          e.preventDefault();
          void send('POST');
        }}
      >
        <label>
          Access key
          <input type="text" value={access} onChange={(e) => setAccess(e.target.value)} required maxLength={64} autoComplete="off" spellCheck={false} />
        </label>
        <label>
          Secret key
          <input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} required maxLength={64} autoComplete="off" />
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Checking with archive.org…' : linked ? 'Replace keys' : 'Save keys'}
          </button>
        </div>
      </form>
    </section>
  );
}
