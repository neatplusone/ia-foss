import { isVisibilityAllowed } from '@ia-foss/core';
import { ProfileAvatarEdit } from './ProfileAvatarEdit';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  fetchItemTiles,
  fetchMyItems,
  fetchUploads,
  thumbnailUrl,
  type SearchDoc,
} from '../../lib/api';
import { getStatsToggles, listsEnabled, reviewsEnabled } from '../../lib/stats';
import { listReviewsByUser } from '../../lib/reviews';
import { getSession } from '../../lib/session';
import { getFavoriteIdentifiers, getUserByUsername } from '../../lib/profile';
import { getUserLists, getListWithItems, type ListSummary } from '../../lib/lists';
import { ProfileActions } from './ProfileActions';
import { ProfileIdentity } from './ProfileIdentity';
import { ProfileOwnerProvider } from './ProfileOwnerContext';
import { ProfileUploads } from './ProfileUploads';
import { MyWebArchive } from '../../save/MyWebArchive';

/**
 * Public user profile at `/details/@{handle}` (archive.org parity). Rendered by the details route
 * when the decoded identifier starts with `@`. Resolves the handle → user via the DB (404 if none),
 * then shows the archive.org-style blue header band + Uploads / Favorites / Lists tabs. The Favorites
 * tab exists only when the operator has favorites enabled (IA_STATS_FAVORITES). The Lists tab exists
 * only when lists are enabled (IA_ENABLE_LISTS) AND the viewer is the profile OWNER — lists are
 * private to their owner (CONTRACT: private scope is per-owner), so a visitor never sees them. All
 * dates: YYYY-MM-DD.
 */

/** `YYYY-MM-DD` (UTC) — house date rule. */
function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** First grapheme of the display name (or handle) for the avatar initial. */
function initial(name: string, handle: string): string {
  const src = name.trim() || handle;
  return (src[0] ?? '?').toUpperCase();
}

function tileFor<T extends SearchDoc>(d: T): T & { thumbUrl?: string } {
  return { ...d, thumbUrl: thumbnailUrl(d.identifier) };
}

/** The first audio/movies upload, if any — the target for the owner's "Play All". */
function firstPlayable(items: SearchDoc[]): string | null {
  const hit = items.find((d) => d.mediatype === 'audio' || d.mediatype === 'movies');
  return hit ? `/details/${encodeURIComponent(hit.identifier)}` : null;
}

/** A plain "list" glyph for the list cards (inline SVG, no per-item thumbnail fetches). */
function ListGlyph() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="8" y1="6" x2="21" y2="6" />
      <line x1="8" y1="12" x2="21" y2="12" />
      <line x1="8" y1="18" x2="21" y2="18" />
      <line x1="3" y1="6" x2="3.01" y2="6" />
      <line x1="3" y1="12" x2="3.01" y2="12" />
      <line x1="3" y1="18" x2="3.01" y2="18" />
    </svg>
  );
}

/**
 * The Lists landing grid: one card per list (title + item count), each linking to the list's item
 * grid (`?tab=lists&list=<id>`). No per-item thumbnails — resolving them would mean an item-metadata
 * fetch per member (not cheap, and only image items carry one), so the card stays a cheap count view.
 */
function ListCards({ lists, profilePath }: { lists: ListSummary[]; profilePath: string }) {
  if (lists.length === 0) {
    return <p className="empty-note">You have no lists yet. Add items to a list from their page.</p>;
  }
  return (
    <div className="lists-grid">
      {lists.map((l) => (
        <Link key={l.id} href={`${profilePath}?tab=lists&list=${l.id}`} className="list-card">
          <span className="list-card-icon" aria-hidden>
            <ListGlyph />
          </span>
          <span className="list-card-body">
            <span className="list-card-title" title={l.title}>
              {l.title}
            </span>
            <span className="list-card-count">
              {l.itemCount.toLocaleString()} {l.itemCount === 1 ? 'item' : 'items'}
            </span>
          </span>
        </Link>
      ))}
    </div>
  );
}

export async function ProfileView({
  handle,
  tab,
  list,
}: {
  handle: string;
  tab?: string;
  /** Selected list id for the Lists tab (`?tab=lists&list=<id>`); owner-only. */
  list?: string;
}) {
  const user = await getUserByUsername(handle);
  if (!user) notFound();

  const session = await getSession();
  const isOwner = session?.user?.id === user.id;

  const toggles = getStatsToggles();
  const favoritesEnabled = toggles.favorites;
  // Lists are PRIVATE to their owner, so the tab (and all list reads below) are owner-gated — a
  // visitor can neither see the tab nor reach a list via a crafted `?tab=lists` URL.
  const canSeeLists = listsEnabled() && isOwner;
  // Favorites tab only exists when enabled; Lists only for the owner when enabled; otherwise Uploads.
  const reviewsOn = reviewsEnabled();
  const activeTab =
    tab === 'favorites' && favoritesEnabled
      ? 'favorites'
      : tab === 'lists' && canSeeLists
        ? 'lists'
        : tab === 'reviews' && reviewsOn
          ? 'reviews'
          : tab === 'collections'
            ? 'collections'
            : tab === 'web-archive'
              ? 'web-archive'
              : 'uploads';

  // The owner sees their OWN uploads at every visibility (authed my-items feed: public/unlisted/
  // private/darkened); a visitor sees the public-only search grid. Same component, same tiles — the
  // owner's non-public items just carry a visibility/darkened badge.
  // Uploads and Collections read the same feed: Collections is the subset that are collections
  // (archive.org's profile "Collections" tab), Uploads is everything.
  const feed =
    activeTab !== 'uploads' && activeTab !== 'collections'
      ? []
      : isOwner
        ? await fetchMyItems(user.id)
        : await fetchUploads(user.id);
  const uploads = activeTab === 'uploads' ? feed : [];
  const collections =
    activeTab === 'collections' ? feed.filter((d) => d.mediatype === 'collection') : [];
  // Reviews this user wrote on other people's (and their own) public items.
  const userReviews = activeTab === 'reviews' ? await listReviewsByUser(user.id) : [];
  const reviewTitles = new Map(
    (userReviews.length > 0
      ? await fetchItemTiles([...new Set(userReviews.map((r) => r.identifier))])
      : []
    ).map((d) => [d.identifier, d.title] as const),
  );
  const favorites =
    activeTab === 'favorites' ? await fetchItemTiles(await getFavoriteIdentifiers(user.id)) : [];

  // Lists tab (owner-only, see canSeeLists). Two shapes: a selected list (`?list=<id>`) shows its
  // items as a tile grid, else the owner's lists show as cards. `getListWithItems` is scoped by the
  // owner's id, so a crafted/foreign `list` id simply resolves to null → the cards view.
  const selectedList =
    activeTab === 'lists' && list ? await getListWithItems(user.id, list) : null;
  const userLists: ListSummary[] =
    activeTab === 'lists' && !selectedList ? await getUserLists(user.id) : [];
  const listTiles =
    selectedList ? await fetchItemTiles(selectedList.identifiers) : [];

  const profilePath = `/details/@${user.username}`;
  // Remove-mode acts on the owner's own uploads only; favorites aren't withdrawable here.
  const ownerIdentifiers = isOwner && activeTab === 'uploads' ? uploads.map((d) => d.identifier) : [];
  // Publish-mode restores only the owner's own WITHDRAWN items: visibility private AND not darkened
  // (a moderator-darkened item is never owner-publishable — the server enforces the same guard).
  const publishableIdentifiers =
    isOwner && activeTab === 'uploads'
      ? (uploads as { identifier: string; visibility?: string; state?: string; darkened?: boolean }[])
          .filter((d) => d.visibility === 'private' && d.state === 'active' && !d.darkened)
          .map((d) => d.identifier)
      : [];
  const playAllHref = isOwner ? firstPlayable(uploads) : null;

  return (
    <ProfileOwnerProvider
      isOwner={isOwner}
      // Withdrawing makes an item private and publishing makes it public: each is offered only
      // where this archive allows that visibility (the server refuses the others anyway).
      identifiers={isVisibilityAllowed('private') ? ownerIdentifiers : []}
      publishableIdentifiers={isVisibilityAllowed('public') ? publishableIdentifiers : []}
    >
      <main className="content content-flush">
        <div className="profile-band">
          <div className="container">
            <div className="profile-band-top">
              <div className="profile-band-inner">
                {isOwner ? (
                  <ProfileAvatarEdit src={user.pictureUrl ?? null} initial={initial(user.name, user.username)} />
                ) : (
                  <div className="profile-avatar" aria-hidden>
                    {user.pictureUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={user.pictureUrl} alt="" />
                    ) : (
                      initial(user.name, user.username)
                    )}
                  </div>
                )}
                <ProfileIdentity
                  name={user.name}
                  username={user.username}
                  memberSince={isoDate(user.createdAt)}
                  bio={user.bio}
                />
              </div>
              <ProfileActions
                profilePath={profilePath}
                settingsHref="/account/settings"
                playAllHref={playAllHref}
              />
            </div>

            <nav className="profile-tabs" aria-label="Profile sections">
              <Link href={profilePath} className={activeTab === 'uploads' ? 'active' : ''}>
                Uploads
              </Link>
              {favoritesEnabled && (
                <Link
                  href={`${profilePath}?tab=favorites`}
                  className={activeTab === 'favorites' ? 'active' : ''}
                >
                  Favorites
                </Link>
              )}
              {canSeeLists && (
                <Link
                  href={`${profilePath}?tab=lists`}
                  className={activeTab === 'lists' ? 'active' : ''}
                >
                  Lists
                </Link>
              )}
              {reviewsOn && (
                <Link
                  href={`${profilePath}?tab=reviews`}
                  className={activeTab === 'reviews' ? 'active' : ''}
                >
                  Reviews
                </Link>
              )}
              <Link
                href={`${profilePath}?tab=collections`}
                className={activeTab === 'collections' ? 'active' : ''}
              >
                Collections
              </Link>
              <Link
                href={`${profilePath}?tab=web-archive`}
                className={activeTab === 'web-archive' ? 'active' : ''}
              >
                Web archives
              </Link>
            </nav>
          </div>
        </div>

        <div className="container">
          {activeTab === 'uploads' ? (
            <ProfileUploads
              items={uploads.map(tileFor)}
              searchLabel="Search uploads"
              emptyNote={
                isOwner
                  ? 'You have not uploaded any items yet.'
                  : 'This user has not uploaded any public items yet.'
              }
            />
          ) : activeTab === 'favorites' ? (
            <ProfileUploads
              items={favorites.map(tileFor)}
              searchLabel="Search favorites"
              emptyNote="No favorites yet."
            />
          ) : activeTab === 'collections' ? (
            <>
              {isOwner ? (
                <p style={{ margin: '16px 0 0' }}>
                  <Link href="/create-collection" className="btn">
                    Create a collection
                  </Link>
                </p>
              ) : null}
            <ProfileUploads
              items={collections.map(tileFor)}
              searchLabel="Search collections"
              emptyNote={
                isOwner
                  ? 'You have not created any collections yet.'
                  : 'This user has not created any public collections yet.'
              }
            />
            </>
          ) : activeTab === 'reviews' ? (
            userReviews.length === 0 ? (
              <p className="profile-empty">
                {isOwner ? 'You have not written any reviews yet.' : 'No reviews yet.'}
              </p>
            ) : (
              <ul className="review-list profile-reviews">
                {userReviews.map((r) => (
                  <li key={r.id} className="review-item">
                    <div className="profile-review-item">
                      <Link href={`/details/${encodeURIComponent(r.identifier)}`}>
                        {reviewTitles.get(r.identifier) || r.identifier}
                      </Link>
                    </div>
                    <div className="review-item-head">
                      <span
                        className="review-stars"
                        role="img"
                        aria-label={`${r.rating} out of 5 stars`}
                      >
                        {[1, 2, 3, 4, 5].map((n) => (
                          <span key={n} className={n <= r.rating ? 'star on' : 'star'} aria-hidden>
                            ★
                          </span>
                        ))}
                      </span>
                      <span className="review-item-title">{r.title}</span>
                    </div>
                    <div className="review-byline">
                      <span className="review-date">{r.date}</span>
                    </div>
                    <p className="review-body">{r.body}</p>
                  </li>
                ))}
              </ul>
            )
          ) : activeTab === 'web-archive' ? (
            // The pages someone saved with "Save also in my web archive" ticked. The list is
            // private: its owner sees it here, everyone else sees an empty tab.
            isOwner ? <MyWebArchive userId={user.id} /> : <p className="profile-empty">No saved web pages.</p>
          ) : selectedList ? (
            // A single list's items as the same tile grid Favorites/Uploads use.
            <div className="list-detail">
              <div className="list-detail-head">
                <Link href={`${profilePath}?tab=lists`} className="list-back">
                  ← All lists
                </Link>
                <h2 className="list-detail-title">{selectedList.title}</h2>
                {selectedList.description && (
                  <p className="list-detail-desc">{selectedList.description}</p>
                )}
              </div>
              <ProfileUploads
                items={listTiles.map(tileFor)}
                searchLabel="Search this list"
                emptyNote="This list has no items yet."
              />
            </div>
          ) : (
            // The Lists landing: the owner's lists as cards, each linking to its item grid.
            <ListCards lists={userLists} profilePath={profilePath} />
          )}
        </div>
      </main>
    </ProfileOwnerProvider>
  );
}
