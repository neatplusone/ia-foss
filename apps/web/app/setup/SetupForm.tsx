'use client';
import { useState } from 'react';
import Link from 'next/link';

export function SetupForm() {
  const [code, setCode] = useState('');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  if (done) {
    return (
      <p className="notice" role="status">
        The owner account has been created. <Link href="/login">Log in →</Link>
      </p>
    );
  }
  return (
    <form
      className="form-card auth-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setError('');
        try {
          const res = await fetch('/api/setup', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ code, email, name, password }),
          });
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          if (res.ok) setDone(true);
          else setError(data.error || 'That did not work. Please try again.');
        } catch {
          setError('That did not work. Please try again.');
        } finally {
          setBusy(false);
        }
      }}
    >
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <label>
        Setup code
        <input type="password" value={code} onChange={(e) => setCode(e.target.value)} required autoComplete="off" />
        <span className="form-hint">The code that was put in this archive’s settings when it was installed.</span>
      </label>
      <label>
        Email address
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required maxLength={254} autoComplete="email" />
      </label>
      <label>
        Name <span className="field-opt">(optional)</span>
        <input type="text" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoComplete="name" />
      </label>
      <label>
        Password
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={12} maxLength={128} autoComplete="new-password" />
        <span className="form-hint">At least 12 characters.</span>
      </label>
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Creating…' : 'Create the owner account'}
        </button>
      </div>
    </form>
  );
}
