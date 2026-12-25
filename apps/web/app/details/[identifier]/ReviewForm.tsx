'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';

/**
 * Write / edit / remove the signed-in viewer's own review of an item (archive.org parity: a star
 * rating, a title and a body). POSTs to the same-origin, session-gated `/api/review`; DELETE removes
 * the viewer's own review. One review per user per item, so when the viewer already has one the form
 * is pre-filled with it. The form's open/closed state lives in the parent ReviewComposer (whose
 * trigger sits in the reviews header); `onDone` fires after a successful save/remove, `onCancel` on
 * dismiss.
 */
const RATING_MAX = 5;
const SUBJECT_MAX = 100;
const BODY_MAX = 5000;

export function ReviewForm({
  identifier,
  own,
  onDone,
  onCancel,
}: {
  identifier: string;
  own: { rating: number; title: string; body: string } | null;
  onDone: () => void;
  onCancel: () => void;
}) {
  const router = useRouter();
  const [rating, setRating] = useState(own?.rating ?? 0);
  const [hover, setHover] = useState(0);
  const [title, setTitle] = useState(own?.title ?? '');
  const [body, setBody] = useState(own?.body ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    // Rating is optional (archive.org parity); a subject and a review body are required.
    if (!title.trim() || !body.trim()) {
      setError('Please add a subject and a review.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/review', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier, rating, title, body }),
      });
      if (!res.ok) {
        const msg = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(msg?.error ?? 'Could not save your review.');
        return;
      }
      onDone();
      router.refresh();
    } catch {
      setError('Could not save your review.');
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/review', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier }),
      });
      if (!res.ok) {
        setError('Could not remove your review.');
        return;
      }
      setRating(0);
      setTitle('');
      setBody('');
      onDone();
      router.refresh();
    } catch {
      setError('Could not remove your review.');
    } finally {
      setBusy(false);
    }
  }

  const shown = hover || rating;
  const canSubmit = !busy && title.trim().length > 0 && body.trim().length > 0;
  return (
    <form className="review-form" onSubmit={submit}>
      <div className="review-field">
        <div className="review-field-label review-field-label-inline">
          <span>Rating</span>
          <span className="review-optional">(optional)</span>
        </div>
        <div className="review-rating-row">
          <div className="review-stars-pick" role="radiogroup" aria-label="Your rating">
            {Array.from({ length: RATING_MAX }, (_, i) => i + 1).map((n) => (
              <button
                key={n}
                type="button"
                className={`star-pick${n <= shown ? ' on' : ''}`}
                onClick={() => setRating(n)}
                onMouseEnter={() => setHover(n)}
                onMouseLeave={() => setHover(0)}
                role="radio"
                aria-checked={rating === n}
                aria-label={`${n} star${n > 1 ? 's' : ''}`}
              >
                ★
              </button>
            ))}
          </div>
          {rating > 0 ? (
            <button type="button" className="review-clear" onClick={() => setRating(0)}>
              Clear
            </button>
          ) : null}
        </div>
      </div>

      <label className="review-field">
        <div className="review-field-label">
          <span>Subject</span>
          <span className="review-count">
            {title.length}/{SUBJECT_MAX}
          </span>
        </div>
        <input
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={SUBJECT_MAX}
        />
      </label>

      <label className="review-field">
        <div className="review-field-label">
          <span>Review</span>
          <span className="review-count">
            {body.length}/{BODY_MAX}
          </span>
        </div>
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          maxLength={BODY_MAX}
          rows={6}
        />
      </label>

      {error ? <p className="review-error">{error}</p> : null}

      <div className="review-form-actions">
        {own ? (
          <button type="button" className="btn-ghost review-remove" onClick={remove} disabled={busy}>
            Remove
          </button>
        ) : null}
        <button type="button" className="review-btn review-btn-cancel" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        <button type="submit" className="review-btn review-btn-submit" disabled={!canSubmit}>
          {busy ? 'Saving…' : own ? 'Update review' : 'Submit review'}
        </button>
      </div>
    </form>
  );
}
