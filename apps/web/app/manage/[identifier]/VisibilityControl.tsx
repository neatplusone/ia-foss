'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

type Visibility = 'public' | 'unlisted' | 'private';

const ORDER: readonly Visibility[] = ['public', 'unlisted', 'private'];
const OPENNESS: Record<Visibility, number> = { private: 0, unlisted: 1, public: 2 };

const LABEL: Record<Visibility, string> = { public: 'Public', unlisted: 'Unlisted', private: 'Private' };

/**
 * The item's visibility, chosen from the same three the upload page offers (those this archive
 * allows). `POST /api/items/visibility` re-checks everything: whose item it is, the viewer's role,
 * and that a moderator has not made it unavailable.
 */
export function VisibilityControl({
  identifier,
  visibility,
  active,
  allowed = ORDER,
  own = true,
  mayPublish = true,
}: {
  identifier: string;
  visibility: string;
  active: boolean;
  /** The visibilities this archive lets people choose. */
  allowed?: readonly string[];
  /** The viewer uploaded this item (false: staff looking at someone else's). */
  own?: boolean;
  /** Whether the viewer may make it more visible (not every member of staff may). */
  mayPublish?: boolean;
}) {
  const router = useRouter();
  const current = (ORDER as readonly string[]).includes(visibility) ? (visibility as Visibility) : 'private';
  const [choice, setChoice] = useState<Visibility>(current);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const whose = own ? 'your' : 'the uploader’s';
  const explain: Record<Visibility, string> = {
    public: 'Listed in search and collections; anyone can open it.',
    unlisted: `Not in search, collections or ${whose} public profile; anyone with the link can open it.`,
    private: own
      ? 'Only you can open it. Nothing is deleted, and you can make it public again at any time.'
      : 'Only the uploader and the people who run this archive can open it. Nothing is deleted.',
  };
  // The current one is always shown, even if the archive no longer offers it for new items.
  const options = ORDER.filter((v) => v === current || allowed.includes(v));
  const blocked = (v: Visibility) =>
    v !== current && ((!active && v !== 'private') || (!mayPublish && OPENNESS[v] > OPENNESS[current]));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy || choice === current) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const res = await fetch('/api/items/visibility', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier, visibility: choice }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; changed?: boolean };
      if (!res.ok || !data.ok) {
        setError(data.error || `Could not change the visibility (HTTP ${res.status}).`);
        return;
      }
      setMessage(data.changed ? `The item is now ${choice}.` : `The item was already ${choice}.`);
      router.refresh();
    } catch {
      setError('Could not reach the server. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="owner-visibility" onSubmit={save}>
      <fieldset className="vis-choices">
        <legend className="sr-only">Who can see this item</legend>
        {options.map((v) => (
          <label key={v} className="vis-choice" data-disabled={blocked(v) ? '' : undefined}>
            <input
              type="radio"
              name="visibility"
              value={v}
              checked={choice === v}
              disabled={busy || blocked(v)}
              onChange={() => {
                setChoice(v);
                setMessage('');
                setError('');
              }}
            />
            <span>
              <b>{LABEL[v]}</b>
              {v === current ? <span className="vis-now"> (now)</span> : null}
              <span className="vis-explain">{explain[v]}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {!mayPublish && current !== 'public' ? (
        <p className="owner-muted">Only the uploader, an owner or an administrator can make it more visible.</p>
      ) : null}
      <div className="vis-actions">
        <button type="submit" className="me-save" disabled={busy || choice === current}>
          {busy ? 'Saving…' : 'Save visibility'}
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
