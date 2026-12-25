'use client';
import Link from 'next/link';
import { useState } from 'react';
import { authClient } from '../lib/auth-client';

/** Asks for a password link. The answer is the same whether or not the address has an account,
 *  so this page cannot be used to find out who has one. */
export function ForgotForm() {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const address = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      setError('Enter the email address of your account.');
      return;
    }
    setError('');
    setBusy(true);
    const { error: err } = await authClient.requestPasswordReset({
      email: address,
      redirectTo: '/reset-password',
    });
    setBusy(false);
    if (err) {
      setError(
        err.status === 429
          ? 'Too many tries. Wait a few minutes and try again.'
          : 'That could not be done just now. Please try again.',
      );
      return;
    }
    setSent(true);
  }

  if (sent) {
    return (
      <>
        <p role="status">
          If an account uses that address, a message with a link is on its way. The link works once,
          for one hour. Look in the spam folder if it does not arrive.
        </p>
        <p className="auth-alt">
          <Link href="/login">Back to log in</Link>
        </p>
      </>
    );
  }

  return (
    <>
      <form className="form-card auth-form" onSubmit={submit} noValidate>
        <p>Enter the email address of your account and we will mail you a link to choose a new password.</p>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        <label>
          Email
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="username"
            autoFocus
          />
        </label>
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Sending…' : 'Send the link'}
          </button>
          <Link href="/login" className="btn">
            Cancel
          </Link>
        </div>
      </form>
    </>
  );
}
