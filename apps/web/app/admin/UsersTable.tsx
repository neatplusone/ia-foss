'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { UserRow } from '../lib/user-admin';
import { copyText } from '../lib/copy-text';

/**
 * The accounts table on the administration page. What is offered here only mirrors the rules;
 * the server applies them again on every change.
 */
export function UsersTable({
  users,
  me,
  offered: offeredFor,
  confirmable,
  resettable,
  labels: ROLE_LABEL,
}: {
  users: UserRow[];
  me: string;
  /** Per account: the roles the person looking may give it (worked out on the server). */
  offered: Record<string, string[]>;
  /** The accounts with an unconfirmed address that the person looking may confirm. */
  confirmable: string[];
  /** The accounts the person looking may make a new password for (never their own). */
  resettable: string[];
  labels: Record<string, string>;
}) {
  const isAdminRole = (role: string) => role === 'owner' || role === 'admin';
  const router = useRouter();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  /** The account whose "Confirm account" was pressed and is waiting for a yes or a no. */
  const [asking, setAsking] = useState('');
  /** The account whose "New password" was pressed and is waiting for a yes or a no. */
  const [askingPassword, setAskingPassword] = useState('');
  /** A password just made: shown once, here, and nowhere else. */
  const [made, setMade] = useState<{ userId: string; email: string; password: string } | null>(null);
  const [copied, setCopied] = useState(false);

  async function newPassword(user: UserRow) {
    setBusy(user.id);
    setError('');
    setDone('');
    setMade(null);
    setCopied(false);
    try {
      const res = await fetch('/api/admin/users/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userId: user.id }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; email?: string; password?: string };
      if (!res.ok || !data.password) setError(data.error || 'That could not be done. Please try again.');
      else setMade({ userId: user.id, email: data.email ?? user.email, password: data.password });
      setAskingPassword('');
    } catch {
      setError('That could not be done. Please try again.');
    } finally {
      setBusy('');
    }
  }

  async function confirmAccount(user: UserRow) {
    setBusy(user.id);
    setError('');
    setDone('');
    try {
      const res = await fetch('/api/admin/users/confirm', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userId: user.id }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) setError(data.error || 'That could not be done. Please try again.');
      else setDone(`${user.email}: account confirmed. They can upload now.`);
      setAsking('');
      router.refresh();
    } catch {
      setError('That could not be done. Please try again.');
    } finally {
      setBusy('');
    }
  }

  async function change(user: UserRow, payload: { role?: string; mayImport?: boolean }, what: string) {
    if (payload.role && (isAdminRole(payload.role) || isAdminRole(user.role))) {
      const label = ROLE_LABEL[payload.role] ?? payload.role;
      if (!window.confirm(`Change ${user.email} from ${ROLE_LABEL[user.role] ?? user.role} to ${label}?`)) return;
    }
    setBusy(user.id);
    setError('');
    setDone('');
    try {
      const res = await fetch('/api/admin/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userId: user.id, ...payload }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) setError(data.error || 'That could not be done. Please try again.');
      else setDone(`${user.email}: ${what}.`);
      router.refresh();
    } catch {
      setError('That could not be done. Please try again.');
    } finally {
      setBusy('');
    }
  }

  return (
    <>
      {error && (
        <p className="flag-error" role="alert">
          {error}
        </p>
      )}
      {done && (
        <p className="notice" role="status">
          {done}
        </p>
      )}
      <div className="saves-scroll">
        <table className="meta-table saves-table admin-users">
          <thead>
            <tr>
              <th scope="col">Account</th>
              <th scope="col">Joined</th>
              <th scope="col">Uploads</th>
              <th scope="col">Role</th>
              <th scope="col">May import from archive.org</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => {
              const offered = offeredFor[u.id] ?? [u.role];
              const locked = offered.length <= 1;
              const staff = isAdminRole(u.role);
              return (
                <tr key={u.id}>
                  <td>
                    <b>{u.name || u.email}</b>
                    {u.id === me ? ' (you)' : ''}
                    <div className="webx-meta">
                      {u.email}
                      {u.handle ? (
                        <>
                          {' · '}
                          <a href={`/details/@${u.handle}`}>@{u.handle}</a>
                        </>
                      ) : null}
                      {u.verified ? '' : ' · '}
                      {u.verified ? null : <b className="admin-unconfirmed">Not confirmed</b>}
                    </div>
                    {!u.verified && confirmable.includes(u.id) ? (
                      asking === u.id ? (
                        <div className="admin-confirm" role="group" aria-label={`Confirm the account ${u.email}`}>
                          <p>
                            Confirm this account without a mailed link? {u.email} will be able to
                            upload. Do this only if you know the address belongs to this person.
                          </p>
                          <button type="button" className="btn btn-primary" disabled={busy !== ''} onClick={() => void confirmAccount(u)}>
                            {busy === u.id ? 'Confirming…' : 'Confirm account'}
                          </button>{' '}
                          <button type="button" className="btn" disabled={busy !== ''} onClick={() => setAsking('')}>
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <div className="admin-confirm">
                          <button type="button" className="btn" disabled={busy !== ''} onClick={() => setAsking(u.id)}>
                            Confirm account
                          </button>
                        </div>
                      )
                    ) : null}
                    {made?.userId === u.id ? (
                      <div className="admin-confirm" role="status">
                        <p>
                          New password for <b>{made.email}</b>, shown only this once. Pass it on; they
                          can change it in their account settings. They have been signed out everywhere.
                        </p>
                        <code style={{ fontSize: 16, userSelect: 'all' }}>{made.password}</code>{' '}
                        <button
                          type="button"
                          className="btn"
                          onClick={() => void copyText(made.password).then(setCopied)}
                        >
                          {copied ? 'Copied' : 'Copy'}
                        </button>{' '}
                        <button type="button" className="btn" onClick={() => setMade(null)}>
                          Done
                        </button>
                      </div>
                    ) : resettable.includes(u.id) ? (
                      askingPassword === u.id ? (
                        <div className="admin-confirm" role="group" aria-label={`New password for ${u.email}`}>
                          <p>
                            Make a new password for {u.email}? Their current password stops working and
                            they are signed out everywhere. Do this only when they have asked you to.
                          </p>
                          <button type="button" className="btn btn-primary" disabled={busy !== ''} onClick={() => void newPassword(u)}>
                            {busy === u.id ? 'Making…' : 'Make a new password'}
                          </button>{' '}
                          <button type="button" className="btn" disabled={busy !== ''} onClick={() => setAskingPassword('')}>
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <div className="admin-confirm">
                          <button type="button" className="btn" disabled={busy !== ''} onClick={() => setAskingPassword(u.id)}>
                            New password
                          </button>
                        </div>
                      )
                    ) : null}
                  </td>
                  <td className="saves-when">{u.joined}</td>
                  <td className="saves-when">
                    {u.uploads === '–' ? u.uploads : <a href={`/admin/items?uploader=${encodeURIComponent(u.id)}`} title="Show this account’s items">{u.uploads}</a>}
                  </td>
                  <td>
                    {locked ? (
                      <span title={u.id === me ? 'You cannot change your own role.' : 'Only an owner can change this account.'}>
                        {ROLE_LABEL[u.role] ?? u.role}
                      </span>
                    ) : (
                      <select
                        value={u.role}
                        disabled={busy !== ''}
                        aria-label={`Role of ${u.email}`}
                        onChange={(e) =>
                          change(u, { role: e.target.value }, `now ${ROLE_LABEL[e.target.value] ?? e.target.value}`)
                        }
                      >
                        {!offered.includes(u.role) && (
                          <option value={u.role}>{ROLE_LABEL[u.role] ?? u.role}</option>
                        )}
                        {offered.map((r) => (
                          <option key={r} value={r}>
                            {ROLE_LABEL[r]}
                          </option>
                        ))}
                      </select>
                    )}
                  </td>
                  <td>
                    {staff ? (
                      <span className="webx-meta">Yes (as {ROLE_LABEL[u.role]?.toLowerCase()})</span>
                    ) : (
                      <label className="admin-check">
                        <input
                          type="checkbox"
                          checked={u.mayImport}
                          disabled={busy !== ''}
                          onChange={(e) =>
                            change(
                              u,
                              { mayImport: e.target.checked },
                              e.target.checked ? 'may now import' : 'may no longer import',
                            )
                          }
                        />{' '}
                        {u.mayImport ? 'Yes' : 'No'}
                        {u.mayImport && !u.verified ? ' (once the account is confirmed)' : ''}
                      </label>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
