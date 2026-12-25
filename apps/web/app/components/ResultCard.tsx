import Link from 'next/link';
import { ColumnsLogo, CommentIcon, EyeIcon, StarIcon } from './icons';
import { mediaType } from '../lib/media';
import { TileThumb } from './TileThumb';

export interface SearchResult {
  identifier: string;
  title: string;
  mediatype: string;
  thumbUrl?: string;
  views?: number;
  favorites?: number;
  reviews?: number;
  /** Shown as archive.org's "by {creator}" line under the title (first one only). */
  creator?: string[];
  /** Owner-only grid badges (set only on the owner's own profile via the authed my-items feed):
   *  the item's visibility and whether it is moderation-darkened. A public, live item shows no
   *  badge — the grid looks exactly as a visitor's does. Never set for public search tiles. */
  visibility?: 'public' | 'unlisted' | 'private';
  darkened?: boolean;
}

/** Owner badge for a non-public or darkened item (newest-wins order: darkened is the loudest). */
function ownerBadge(item: SearchResult): { label: string; cls: string } | null {
  if (item.darkened) return { label: 'Removed', cls: 'badge-darkened' };
  if (item.visibility === 'private') return { label: 'Private', cls: 'badge-private' };
  if (item.visibility === 'unlisted') return { label: 'Unlisted', cls: 'badge-unlisted' };
  return null;
}

/** archive.org-style result tile: thumbnail (columns fallback), title, stats row. */
export function ResultCard({ item }: { item: SearchResult }) {
  const mt = mediaType(item.mediatype);
  const badge = ownerBadge(item);
  return (
    <div className="result-card">
      <Link href={`/details/${encodeURIComponent(item.identifier)}`}>
        <div className="thumb">
          {badge && <span className={`vis-badge ${badge.cls}`}>{badge.label}</span>}
          {item.thumbUrl ? (
            <TileThumb src={item.thumbUrl} />
          ) : (
            <ColumnsLogo />
          )}
        </div>
      </Link>
      <Link href={`/details/${encodeURIComponent(item.identifier)}`} className="title" title={item.title}>
        {item.title}
      </Link>
      {item.creator?.[0] && <div className="byline">by {item.creator[0]}</div>}
      <div className="stats">
        <span className="stat glyph" title={mt.label} style={{ color: mt.color }}>
          <mt.Icon size={15} />
        </span>
        <span className="stat">
          <EyeIcon /> {item.views ?? 0}
        </span>
        <span className="stat">
          <StarIcon /> {item.favorites ?? 0}
        </span>
        <span className="stat">
          <CommentIcon /> {item.reviews ?? 0}
        </span>
      </div>
    </div>
  );
}
