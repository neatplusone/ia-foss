'use client';

import { copyText } from '../../lib/copy-text';
import { useState } from 'react';
import Link from 'next/link';
import { Share2, Star, Settings, Pencil, Trash2, Globe, PlayCircle } from 'lucide-react';
import { useOwner } from './ProfileOwnerContext';

/**
 * The action buttons in the top-right of the profile band (archive.org parity).
 *
 * Visitor view: Share (copies the profile URL — same-origin, nothing leaves the page) + a disabled
 * Favorite (no Follow model exists yet, so we show it dead-but-honest rather than pretending).
 *
 * Owner view (the signed-in user looking at their OWN profile): Settings, Share, Edit, Remove items,
 * and Play All — matching archive.org. Edit and Remove items flip shared state in the owner context
 * (consumed by the identity block and the uploads grid); the others are plain links/clipboard.
 */
export function ProfileActions({
  profilePath,
  settingsHref,
  playAllHref,
}: {
  profilePath: string;
  settingsHref: string;
  playAllHref: string | null;
}) {
  const owner = useOwner();
  const [copied, setCopied] = useState(false);

  async function share() {
    try {
      const url = new URL(profilePath, window.location.origin).toString();
      if (!(await copyText(url))) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable (insecure context / denied) — leave the UI unchanged.
    }
  }

  const shareBtn = (
    <button type="button" className="profile-action" onClick={share}>
      <Share2 size={16} aria-hidden />
      <span>{copied ? 'Copied' : 'Share'}</span>
    </button>
  );

  if (owner?.isOwner) {
    return (
      <div className="profile-actions">
        <Link href={settingsHref} className="profile-action">
          <Settings size={16} aria-hidden />
          <span>Settings</span>
        </Link>
        {shareBtn}
        <button
          type="button"
          className="profile-action"
          onClick={() => (owner.editMode ? owner.cancelEdit() : owner.startEdit())}
          aria-pressed={owner.editMode}
        >
          <Pencil size={16} aria-hidden />
          <span>Edit</span>
        </button>
        <button
          type="button"
          className="profile-action"
          onClick={() => (owner.removeMode ? owner.cancelRemove() : owner.startRemove())}
          aria-pressed={owner.removeMode}
          disabled={owner.identifiers.length === 0}
        >
          <Trash2 size={16} aria-hidden />
          <span>Remove items</span>
        </button>
        {owner.publishableIdentifiers.length > 0 ? (
          <button
            type="button"
            className="profile-action"
            onClick={() => (owner.publishMode ? owner.cancelPublish() : owner.startPublish())}
            aria-pressed={owner.publishMode}
          >
            <Globe size={16} aria-hidden />
            <span>Publish items</span>
          </button>
        ) : null}
        {playAllHref ? (
          <Link href={playAllHref} className="profile-action">
            <PlayCircle size={16} aria-hidden />
            <span>Play All</span>
          </Link>
        ) : null}
      </div>
    );
  }

  return (
    <div className="profile-actions">
      {shareBtn}
      <button
        type="button"
        className="profile-action"
        disabled
        title="Following accounts isn’t available yet"
        aria-disabled
      >
        <Star size={16} aria-hidden />
        <span>Favorite</span>
      </button>
    </div>
  );
}
