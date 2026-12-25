import Link from 'next/link';
import { ReviewComposer } from './ReviewComposer';
import type { ReviewSummary, ReviewView } from '../../lib/reviews';

/**
 * The Reviews block on an item's details page (archive.org parity): an average-rating header, the
 * viewer's write/edit-a-review affordance (or a sign-in prompt), and the list of reviews. All data
 * is loaded server-side by the page; this component only renders. Rendered only when the operator
 * has enabled reviews (IA_ENABLE_REVIEWS).
 */

/** Five star glyphs, the first `Math.round(value)` filled — a compact rating readout. */
function Stars({ value, label }: { value: number; label?: string }) {
  const filled = Math.round(value);
  return (
    <span className="review-stars" role="img" aria-label={label ?? `${value} out of 5 stars`}>
      {[1, 2, 3, 4, 5].map((n) => (
        <span key={n} className={n <= filled ? 'star on' : 'star'} aria-hidden>
          ★
        </span>
      ))}
    </span>
  );
}

export function ReviewsSection({
  identifier,
  summary,
  reviews,
  signedIn,
  ownReview,
}: {
  identifier: string;
  summary: ReviewSummary;
  reviews: ReviewView[];
  signedIn: boolean;
  ownReview: { rating: number; title: string; body: string } | null;
}) {
  // The count lives in the heading ("Reviews (N)"); the summary on the right carries the average
  // stars, shown only when at least one review is actually rated (an unrated-only set averages 0,
  // which would otherwise render an empty 0.0).
  const summaryNode =
    summary.average > 0 ? (
      <div className="reviews-summary">
        <Stars value={summary.average} label={`Average ${summary.average} out of 5 stars`} />
        <span className="reviews-avg">{summary.average.toFixed(1)}</span>
      </div>
    ) : null;

  return (
    <section className="reviews" aria-label="Reviews">
      <ReviewComposer
        identifier={identifier}
        signedIn={signedIn}
        own={ownReview}
        count={summary.count}
        summaryNode={summaryNode}
      />

      {reviews.length > 0 ? (
        <ul className="review-list">
          {reviews.map((r) => (
            <li key={r.id} className={`review-item${r.isOwn ? ' is-own' : ''}`}>
              <div className="review-item-head">
                {r.rating > 0 ? (
                  <Stars value={r.rating} label={`${r.rating} out of 5 stars`} />
                ) : null}
                <span className="review-item-title">{r.title}</span>
              </div>
              <div className="review-byline">
                {r.reviewerUsername ? (
                  <Link href={`/details/@${r.reviewerUsername}`}>{r.reviewerName}</Link>
                ) : (
                  <span>{r.reviewerName}</span>
                )}
                <span className="review-date"> · {r.date}</span>
                {r.isOwn ? <span className="review-own-tag"> · your review</span> : null}
              </div>
              <p className="review-body">{r.body}</p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="empty-note">No reviews yet — be the first to review this item.</p>
      )}
    </section>
  );
}
