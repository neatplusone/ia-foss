'use client';
import Link from 'next/link';
import { useState } from 'react';
import { signUp } from '../lib/auth-client';
import { normalizeUsername, validateUsername } from '../lib/username';

/** Interactive sign-up form (client). Posts to the same-origin Better-Auth endpoint
 *  (/api/auth/sign-up/email); on success a verification email is sent (Mailpit in dev) and the
 *  "verify your email" panel is shown. Only rendered when open registration is enabled
 *  (app/signup/page.tsx decides that server-side). */
export function SignupForm({ mail = true }: { mail?: boolean }) {
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [agree, setAgree] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError('Enter a valid email address.');
      return;
    }
    if (name.trim().length < 2) {
      setError('Choose a screen name of at least 2 characters.');
      return;
    }
    // Username is OPTIONAL. When present it must be a valid @handle; the public profile link
    // (/details/@handle) appears only once a username is set.
    const handle = normalizeUsername(username);
    if (handle) {
      const handleErr = validateUsername(handle);
      if (handleErr) {
        setError(handleErr);
        return;
      }
    }
    if (password.length < 8) {
      setError('Use a password of at least 8 characters.');
      return;
    }
    if (password !== confirm) {
      setError('Passwords do not match.');
      return;
    }
    if (!agree) {
      setError('Please accept the terms to continue.');
      return;
    }
    setError('');
    setBusy(true);
    const { error: err } = await signUp.email({
      email: email.trim(),
      name: name.trim(),
      password,
      callbackURL: '/',
      // Only send a username when the user chose one (additionalField on auth.user).
      ...(handle ? { username: handle } : {}),
    });
    setBusy(false);
    if (err) {
      const msg = err.message || '';
      // The DB `@unique` on username (or the server validator) surfaces here → friendly message.
      if (/taken|already|unique|duplicate/i.test(msg)) {
        setError('That username is already taken — choose another.');
      } else {
        setError(msg || 'Could not create your account. Please try again.');
      }
      return;
    }
    setDone(true);
  }

  if (done && !mail) {
    return (
      <p className="notice" role="status">
        Your account was created, and you can <Link href="/login">log in</Link>. This archive
        cannot send email, so no confirmation link was sent to <b>{email.trim()}</b>. Uploading
        stays closed until the people who run this archive confirm your account: ask them to,
        and tell them the email address you signed up with.
      </p>
    );
  }
  if (done) {
    return (
      <p className="notice" role="status">
        Your account was created. We&apos;ve sent a verification link to <b>{email.trim()}</b> —
        open it to confirm your email address. After that you can <Link href="/login">log in</Link>.
      </p>
    );
  }

  return (
    <form className="form-card auth-form" onSubmit={submit} noValidate>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {!mail ? (
        <p className="notice" role="note">
          This archive cannot send email, so it cannot confirm your address by itself. You can
          create an account and log in, but uploading stays closed until the people who run this
          archive confirm your account. You will need to ask them.
        </p>
      ) : null}
      <label>
        Email
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          autoComplete="email"
          autoFocus
        />
      </label>
      <label>
        Screen name
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoComplete="nickname"
        />
      </label>
      <label>
        Username <span className="field-opt">(optional — your public @handle)</span>
        <input
          type="text"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          autoComplete="username"
          inputMode="text"
          placeholder="e.g. ada_lovelace"
          spellCheck={false}
        />
      </label>
      <div className="form-row">
        <label>
          Password
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
          />
        </label>
        <label>
          Confirm password
          <input
            type="password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            autoComplete="new-password"
          />
        </label>
      </div>
      <label className="checkbox">
        <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} /> I
        agree to the terms of use
      </label>
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Creating account…' : 'Create account'}
        </button>
        <Link href="/" className="btn">
          Cancel
        </Link>
      </div>
    </form>
  );
}
