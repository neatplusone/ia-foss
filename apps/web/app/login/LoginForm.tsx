'use client';
import Link from 'next/link';
import { useState } from 'react';
import { signIn } from '../lib/auth-client';

/** The interactive log-in form (client). Posts email+password to the same-origin Better-Auth
 *  endpoint (/api/auth/sign-in/email); on success the session cookie is set on the app origin and
 *  the user is returned home. The signed-out "Sign up" alt-link is shown only when the instance
 *  has open registration — the server page reads that policy and passes it down. */
/**
 * Where to go after a successful login: the `?next=` path when it is a plain same-site path, else
 * the home page. Only a single leading "/" is accepted — never "//host", a backslash variant or a
 * scheme — so the parameter cannot be used to bounce a visitor to another site.
 */
export function safeNext(next: string | null): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || /[\\\u0000-\u001f]/.test(next)) {
    return '/';
  }
  return next;
}

export function LoginForm({ openRegistration }: { openRegistration: boolean }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim() || !password) {
      setError('Enter your email and password.');
      return;
    }
    setError('');
    setBusy(true);
    const { error: err } = await signIn.email({
      email: email.trim(),
      password,
      rememberMe: remember,
      callbackURL: '/',
    });
    if (err) {
      setBusy(false);
      setError(err.message || 'Could not sign you in. Check your email and password.');
      return;
    }
    // Full navigation so the server-rendered shell re-reads the fresh session cookie.
    window.location.assign(safeNext(new URLSearchParams(window.location.search).get('next')));
  }

  return (
    <>
      <form className="form-card auth-form" onSubmit={submit} noValidate>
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
        <label>
          Password
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
          />
        </label>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
          />{' '}
          Keep me logged in
        </label>
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Logging in…' : 'Log in'}
          </button>
          <Link href="/" className="btn">
            Cancel
          </Link>
        </div>
      </form>

      <p className="auth-alt">
        <Link href="/forgot-password">Forgot your password?</Link>
      </p>

      {openRegistration ? (
        <p className="auth-alt">
          Don&apos;t have an account? <Link href="/signup">Sign up for free</Link>
        </p>
      ) : null}
    </>
  );
}
