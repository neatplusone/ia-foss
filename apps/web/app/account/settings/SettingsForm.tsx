'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { authClient } from '../../lib/auth-client';
import { normalizeUsername, validateUsername } from '../../lib/username';

interface Props {
  name: string;
  email: string;
  handle: string | null;
  bio: string;
  profileHref: string;
  /** Outgoing mail is set up, so an address change can be confirmed by mail. */
  canChangeEmail: boolean;
  /** The picture control (its own small form), shown first as on archive.org. */
  picture?: React.ReactNode;
}

/**
 * The editable part of Account Settings, in archive.org's order: one form, "Cancel" and
 * "Save Changes" at the top beside the heading. Only what changed is sent. A new password needs the
 * current one and signs the account out everywhere else.
 */
export function SettingsForm(props: Props) {
  const router = useRouter();
  const [name, setName] = useState(props.name);
  const [handle, setHandle] = useState(props.handle ?? '');
  const [bio, setBio] = useState(props.bio);
  const [email, setEmail] = useState(props.email);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');

  const profileChanged =
    name.trim() !== props.name || bio.trim() !== props.bio || (handle.trim() !== '' && normalizeUsername(handle) !== (props.handle ?? ''));
  const newEmail = email.trim().toLowerCase();
  const emailChanged = props.canChangeEmail && newEmail !== props.email.toLowerCase();
  const dirty = profileChanged || next !== '' || emailChanged;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setSaved('');
    if (!name.trim()) return setError('Your screenname cannot be empty.');
    const typed = handle.trim() ? normalizeUsername(handle) : '';
    const wantHandle = typed && typed !== (props.handle ?? '') ? typed : '';
    if (wantHandle) {
      const bad = validateUsername(wantHandle);
      if (bad) return setError(bad);
    }
    if (emailChanged && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
      return setError('That does not look like an email address.');
    }
    if (next) {
      if (next.length < 8) return setError('A new password needs at least 8 characters.');
      if (!current) return setError('Enter your current password to set a new one.');
    }
    setBusy(true);
    const done: string[] = [];
    if (profileChanged) {
      const res = await fetch('/api/profile', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, bio, ...(wantHandle ? { username: wantHandle } : {}) }),
      }).catch(() => null);
      const data = res ? ((await res.json().catch(() => ({}))) as { ok?: boolean; error?: string }) : {};
      if (!res || !res.ok || !data.ok) {
        setBusy(false);
        return setError(data.error || 'Your changes could not be saved right now. Please try again.');
      }
      done.push('profile');
    }
    if (next) {
      const { error: err } = await authClient.changePassword({
        currentPassword: current,
        newPassword: next,
        revokeOtherSessions: true,
      });
      if (err) {
        setBusy(false);
        return setError(
          err.status === 429
            ? 'Too many attempts. Please wait a moment and try again.'
            : `${done.length ? 'Your profile was saved, but the password was not changed. ' : ''}The current password is not right, or the new one was not accepted.`,
        );
      }
      setCurrent('');
      setNext('');
      done.push('password');
    }
    if (emailChanged) {
      const { error: err } = await authClient.changeEmail({ newEmail, callbackURL: '/account/settings' });
      if (err) {
        setBusy(false);
        return setError(
          err.status === 429
            ? 'Too many attempts. Please wait a moment and try again.'
            : 'The email address could not be changed right now. Please try again.',
        );
      }
      setEmail(props.email);
      done.push('email');
    }
    setBusy(false);
    setSaved(
      [
        'Saved.',
        done.includes('password') ? 'Your password is changed and other devices were signed out.' : '',
        done.includes('email')
          ? `To finish changing your address, open the link we sent to ${props.email}, then the one sent to ${newEmail}. Until then your address stays the same.`
          : '',
      ]
        .filter(Boolean)
        .join(' '),
    );
    router.refresh();
  }

  return (
    <form className="acct-form" onSubmit={save} noValidate>
      <div className="acct-head">
        <h1>Account Settings</h1>
        <Link className="acct-cancel" href={props.profileHref}>
          Cancel
        </Link>
        <button type="submit" className="acct-save" disabled={!dirty || busy}>
          {busy ? 'Saving…' : 'Save Changes'}
        </button>
      </div>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {saved ? (
        <p className="notice" role="status">
          {saved}
        </p>
      ) : null}

      {props.picture}

      <label className="acct-field">
        <span className="acct-h">Change Screenname</span>
        <span className="acct-note">
          The name shown on your uploads and reviews. Changing it does not change the address of
          your page.
        </span>
        <input type="text" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
      </label>

      <label className="acct-field">
        <span className="acct-h">
          Username
        </span>
        <span className="acct-note">
          {props.handle ? (
            <>
              Your uploads, favorites and lists are on your page,{' '}
              <Link href={`/details/@${props.handle}`}>@{props.handle}</Link>. The username is part
              of that page’s address. You can change it once every 30 days; the old one keeps
              leading to your page and is never given to anyone else.
            </>
          ) : (
            'Lowercase letters, digits and underscores. It becomes part of the address of your page.'
          )}
        </span>
        <input
          type="text"
          value={handle}
          placeholder="yourname"
          autoCapitalize="none"
          spellCheck={false}
          onChange={(e) => setHandle(e.target.value)}
        />
      </label>

      <label className="acct-field">
        <span className="acct-h">About you</span>
        <span className="acct-note">Shown at the top of your page.</span>
        <textarea value={bio} maxLength={1000} rows={3} onChange={(e) => setBio(e.target.value)} />
      </label>

      {props.canChangeEmail ? (
        <label className="acct-field">
          <span className="acct-h">Change Email</span>
          <span className="acct-note">
            You sign in with this address. A change is confirmed by mail, first at your current
            address and then at the new one.
          </span>
          <input
            type="email"
            value={email}
            autoComplete="email"
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
      ) : (
        <div className="acct-field">
          <span className="acct-h">Email</span>
          <span className="acct-note">
            {props.email} — the address cannot be changed here right now (it has to be confirmed
            by mail first). Ask the people who run this archive.
          </span>
        </div>
      )}

      <div className="acct-field">
        <span className="acct-h">Change Password</span>
        <span className="acct-note">Leave both boxes empty to keep your password.</span>
        <div className="acct-pw">
          <input
            type={show ? 'text' : 'password'}
            value={current}
            placeholder="Current password"
            autoComplete="current-password"
            aria-label="Current password"
            onChange={(e) => setCurrent(e.target.value)}
          />
          <input
            type={show ? 'text' : 'password'}
            value={next}
            placeholder="New password (8 characters or more)"
            autoComplete="new-password"
            aria-label="New password"
            onChange={(e) => setNext(e.target.value)}
          />
          <button type="button" className="acct-eye" onClick={() => setShow((s) => !s)}>
            {show ? 'Hide' : 'Show'}
          </button>
        </div>
      </div>
    </form>
  );
}
