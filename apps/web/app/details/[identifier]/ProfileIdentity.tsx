'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useOwner } from './ProfileOwnerContext';

/**
 * The name / handle / member-since / bio block in the profile band.
 *
 * For everyone it renders the static identity. For the OWNER, when they click "Edit" (which flips
 * `editMode` in the owner context), it swaps to an inline name + bio form that POSTs to
 * `/api/profile` (same-origin, session-gated, writes only the caller's own row). On success it
 * refreshes the server component so the new values render, then leaves edit mode.
 */
export function ProfileIdentity({
  name,
  username,
  memberSince,
  bio,
}: {
  name: string;
  username: string;
  memberSince: string;
  bio: string | null;
}) {
  const owner = useOwner();
  const router = useRouter();
  const [draftName, setDraftName] = useState(name);
  const [draftBio, setDraftBio] = useState(bio ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const editing = owner?.isOwner && owner.editMode;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const res = await fetch('/api/profile', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: draftName, bio: draftBio }),
      });
      if (!res.ok) {
        setError('Could not save. Please try again.');
        return;
      }
      owner?.cancelEdit();
      router.refresh();
    } catch {
      setError('Could not save. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  if (editing) {
    return (
      <form className="profile-id profile-edit" onSubmit={save}>
        <label className="profile-edit-field">
          <span>Display name</span>
          <input
            type="text"
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            maxLength={120}
            autoFocus
          />
        </label>
        <label className="profile-edit-field">
          <span>Bio</span>
          <textarea
            value={draftBio}
            onChange={(e) => setDraftBio(e.target.value)}
            maxLength={1000}
            rows={3}
          />
        </label>
        {error ? <p className="profile-edit-error">{error}</p> : null}
        <div className="profile-edit-actions">
          <button type="submit" className="btn-primary" disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => owner?.cancelEdit()}
            disabled={saving}
          >
            Cancel
          </button>
        </div>
      </form>
    );
  }

  return (
    <div className="profile-id">
      <h1 className="profile-name">{name || username}</h1>
      <div className="profile-handle">@{username}</div>
      <div className="profile-member">Member since {memberSince}</div>
      {bio ? <p className="profile-bio">{bio}</p> : null}
    </div>
  );
}
