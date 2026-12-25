'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

/** The kinds an uploader or staff may file an item as (the API's CHOOSABLE_MEDIATYPES), with labels. */
export const MEDIATYPE_CHOICES = [
  { key: 'movies', label: 'Video' },
  { key: 'audio', label: 'Audio' },
  { key: 'texts', label: 'Texts' },
  { key: 'image', label: 'Images' },
  { key: 'software', label: 'Software' },
  { key: 'data', label: 'Data' },
] as const;
const CHOICES = MEDIATYPE_CHOICES;
const LABEL: Record<string, string> = Object.fromEntries(CHOICES.map((c) => [c.key, c.label]));

/**
 * What kind of item this is: it decides which viewer the item page shows and where the item is
 * listed. `POST /api/items/mediatype` re-checks whose item it is and the viewer's role.
 */
export function MediatypeControl({
  identifier,
  mediatype,
  guessed,
  suggestion,
}: {
  identifier: string;
  mediatype: string;
  /** Nobody picked it yet: the archive works it out from the files. */
  guessed: boolean;
  /** What most of the item's own files are, when that differs from what it is filed as. */
  suggestion: string | null;
}) {
  const router = useRouter();
  const [choice, setChoice] = useState(mediatype);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const res = await fetch('/api/items/mediatype', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier, mediatype: choice }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; changed?: boolean };
      if (!res.ok || !data.ok) {
        setError(data.error || `Could not change the media type (HTTP ${res.status}).`);
        return;
      }
      setMessage(data.changed ? `The item is now filed under ${LABEL[choice] ?? choice}.` : `Kept as ${LABEL[choice] ?? choice}.`);
      router.refresh();
    } catch {
      setError('Could not reach the server. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="owner-visibility" onSubmit={save}>
      <p className="owner-muted">
        It decides how the item page shows the files and where the item is listed.
        {guessed
          ? ' Nobody has picked it yet, so it is worked out from the files each time they change: whatever holds most of the item’s size. Once you save a choice here, it stays.'
          : ''}
      </p>
      {suggestion ? (
        <p className="notice">
          Most of this item’s files are {LABEL[suggestion]?.toLowerCase() ?? suggestion}, but it is filed under{' '}
          {LABEL[mediatype] ?? mediatype}.{' '}
          {choice !== suggestion ? (
            <button type="button" className="fm-btn" disabled={busy} onClick={() => setChoice(suggestion)}>
              Choose {LABEL[suggestion] ?? suggestion}
            </button>
          ) : null}
        </p>
      ) : null}
      <div className="vis-actions">
        <label>
          <span className="sr-only">Media type</span>
          <select
            value={choice}
            disabled={busy}
            onChange={(e) => {
              setChoice(e.target.value);
              setMessage('');
              setError('');
            }}
          >
            {CHOICES.map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
                {c.key === mediatype ? ' (now)' : ''}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" className="me-save" disabled={busy || (choice === mediatype && !guessed)}>
          {busy ? 'Saving…' : choice === mediatype && guessed ? 'Keep this' : 'Save media type'}
        </button>
        {error && (
          <span className="me-problem" role="alert">
            {error}
          </span>
        )}
        {message && (
          <span className="me-saved" role="status">
            {message}
          </span>
        )}
      </div>
    </form>
  );
}
