'use client';

import Link from 'next/link';
import { PlusCircle } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { CommentIcon } from '../../components/icons';
import { ReviewForm } from './ReviewForm';

/**
 * The Reviews header row (archive.org parity): the comment glyph + "Reviews" title, the average-rating
 * summary (server-rendered, passed as `summaryNode`), and — aligned to the right, inside the head —
 * the write/edit affordance. Clicking it reveals the write form just below the head. A signed-out
 * viewer gets a link to log in instead. Owning the open state here is what lets the trigger live in
 * the head while the form renders beneath it.
 */
export function ReviewComposer({
  identifier,
  signedIn,
  own,
  count,
  summaryNode,
}: {
  identifier: string;
  signedIn: boolean;
  own: { rating: number; title: string; body: string } | null;
  count: number;
  summaryNode: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const label = own ? 'Edit review' : 'Add review';

  return (
    <>
      <div className="reviews-head">
        <CommentIcon size={22} />
        <h3>
          Reviews{count > 0 ? <span className="reviews-count"> ({count})</span> : null}
        </h3>
        {summaryNode}
        <div className="reviews-head-actions">
          {signedIn ? (
            <button
              type="button"
              className="review-add"
              onClick={() => setOpen((o) => !o)}
              aria-expanded={open}
            >
              <PlusCircle size={16} className="review-add-icon" aria-hidden />
              {label}
            </button>
          ) : (
            <Link href="/login" className="review-add">
              <PlusCircle size={16} className="review-add-icon" aria-hidden />
              Add review
            </Link>
          )}
        </div>
      </div>

      {open && signedIn ? (
        <ReviewForm
          identifier={identifier}
          own={own}
          onDone={() => setOpen(false)}
          onCancel={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
