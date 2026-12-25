'use client';

import { copyText } from '../lib/copy-text';
import { useState } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Administration: make an account for someone. The server makes a password and it is shown here
 * once, for the administrator to pass on. Closed until asked for, so the Users page stays short.
 */
export function NewAccount({ mayMakeModerators }: { mayMakeModerators: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState('uploader');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [made, setMade] = useState<{ email: string; password: string } | null>(null);
  const [copied, setCopied] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setMade(null);
    setCopied(false);
    try {
      const res = await fetch('/api/admin/users/create', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, name, role }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; email?: string; password?: string };
      if (!res.ok || !data.password || !data.email) {
        setError(data.error || 'The account could not be made. Please try again.');
        return;
      }
      setMade({ email: data.email, password: data.password });
      setEmail('');
      setName('');
      setRole('uploader');
      router.refresh();
    } catch {
      setError('The account could not be made. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <p>
        <button type="button" className="btn" onClick={() => setOpen(true)}>
          Add an account
        </button>
      </p>
    );
  }
  return (
    <section className="upload-card">
      <h2>Add an account</h2>
      <p className="acct-note">
        For someone who should be able to sign in here. A password is made for them and shown to
        you once; pass it on, and ask them to change it under Account settings. No email is sent.
      </p>
      <form onSubmit={submit} className="admin-search" style={{ flexWrap: 'wrap' }}>
        <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Email address" aria-label="Email address" autoComplete="off" maxLength={254} />
        <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="Name (optional)" aria-label="Name" autoComplete="off" maxLength={80} />
        {mayMakeModerators && (
          <select value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role">
            <option value="uploader">Member</option>
            <option value="moderator">Moderator</option>
          </select>
        )}
        <button type="submit" className="btn" disabled={busy}>
          {busy ? 'Adding…' : 'Add'}
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => {
            setOpen(false);
            setMade(null);
            setError('');
          }}
        >
          Close
        </button>
      </form>
      {error && (
        <p className="flag-error" role="alert">
          {error}
        </p>
      )}
      {made && (
        <div className="notice" role="status">
          <p style={{ marginTop: 0 }}>
            The account for <b>{made.email}</b> is ready. Its password, shown only this once:
          </p>
          <p>
            <code style={{ fontSize: 16, userSelect: 'all' }}>{made.password}</code>{' '}
            <button
              type="button"
              className="btn"
              onClick={() => {
                void copyText(made.password).then(setCopied);
              }}
            >
              {copied ? 'Copied' : 'Copy'}
            </button>
          </p>
          <p style={{ marginBottom: 0 }}>
            To make them an administrator, change their role in the table below.
          </p>
        </div>
      )}
    </section>
  );
}
