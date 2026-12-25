'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { authClient } from '../lib/auth-client';

const MIN = 8;

/**
 * The form the mailed link opens. The link's one-use code arrives in the address; it is read once
 * and taken out of the address bar straight away, so it is not left in the history or copied
 * along with the address.
 */
export function ResetForm() {
  const [token, setToken] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [ready, setReady] = useState(false);
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const t = q.get('token');
    if (t && /^[A-Za-z0-9_-]{8,200}$/.test(t)) setToken(t);
    else setStale(true);
    try {
      window.history.replaceState(window.history.state, '', window.location.pathname);
    } catch {
      /* the address just stays */
    }
    setReady(true);
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!token) return;
    if (password.length < MIN) {
      setError(`Use at least ${MIN} characters.`);
      return;
    }
    if (password !== again) {
      setError('The two passwords are not the same.');
      return;
    }
    setError('');
    setBusy(true);
    const { error: err } = await authClient.resetPassword({ newPassword: password, token });
    setBusy(false);
    if (err) {
      if (err.status === 429) setError('Too many tries. Wait a few minutes and try again.');
      else if (/token/i.test(`${err.code ?? ''} ${err.message ?? ''}`)) setStale(true);
      else setError(err.message || 'That password could not be set. Please try another.');
      return;
    }
    setDone(true);
  }

  if (!ready) return null;

  if (done) {
    return (
      <>
        <p role="status">Your password is changed, and you have been signed out everywhere else.</p>
        <p className="auth-alt">
          <Link href="/login">Log in with the new password</Link>
        </p>
      </>
    );
  }

  if (stale || !token) {
    return (
      <>
        <p role="alert">This link has been used already or is more than an hour old.</p>
        <p className="auth-alt">
          <Link href="/forgot-password">Ask for a new link</Link>
        </p>
      </>
    );
  }

  return (
    <form className="form-card auth-form" onSubmit={submit} noValidate>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <label>
        New password
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="new-password"
          autoFocus
        />
      </label>
      <label>
        The same password again
        <input
          type="password"
          value={again}
          onChange={(e) => setAgain(e.target.value)}
          autoComplete="new-password"
        />
      </label>
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Saving…' : 'Set the new password'}
        </button>
      </div>
    </form>
  );
}
