'use client';
import { useState } from 'react';
import { authClient } from '../../lib/auth-client';

/**
 * "Delete account", as on archive.org: asks for the password and an explicit confirmation.
 * Says plainly what goes and what stays — uploads are NOT removed with the account.
 */
export function DeleteAccount() {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function remove(e: React.FormEvent) {
    e.preventDefault();
    if (!password || !sure || busy) return;
    setBusy(true);
    setError('');
    try {
      const { error: err } = await authClient.deleteUser({ password });
      if (err) {
        setError(
          err.status === 400 && err.message && !/password/i.test(err.message)
            ? err.message
            : 'That password is not right, or the account could not be deleted. Nothing was changed.',
        );
        return;
      }
      window.location.assign('/');
    } catch {
      setError('The account could not be deleted right now. Nothing was changed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="acct-field acct-delete">
      <span className="acct-h">Delete account</span>
      {!open ? (
        <button type="button" className="btn" onClick={() => setOpen(true)}>
          Delete my account…
        </button>
      ) : (
        <form onSubmit={remove}>
          <p className="acct-note">
            This removes your account for good: your sign-in, your keys, your favorites, reviews
            and lists. <b>It does not remove what you uploaded</b> — your items stay in the
            archive without an account behind them, and you will no longer be able to edit or
            remove them, or open the ones you kept private. Change or remove items first if you
            do not want them kept. The address of your page will not be given to anyone else.
          </p>
          <input
            type="password"
            value={password}
            placeholder="Your password"
            autoComplete="current-password"
            aria-label="Your password"
            onChange={(e) => setPassword(e.target.value)}
          />
          <label className="checkbox" style={{ display: 'block', margin: '8px 0' }}>
            <input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} /> I
            understand that this cannot be undone and that my uploads stay.
          </label>
          {error && (
            <p className="flag-error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="btn btn-danger" disabled={!password || !sure || busy}>
            {busy ? 'Deleting…' : 'Delete account'}
          </button>{' '}
          <button type="button" className="btn" onClick={() => setOpen(false)}>
            Cancel
          </button>
        </form>
      )}
    </section>
  );
}
