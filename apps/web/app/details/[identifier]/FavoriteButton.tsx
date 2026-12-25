'use client';
/**
 * The archive.org-style Favorite (star) button on /details. Rendered ONLY when the operator has
 * favorites enabled AND the visitor is signed in (the server decides both — see page.tsx). It POSTs
 * to the same-origin `/api/favorite` route (never the ITEMS API cross-origin), so the session cookie
 * stays on APP_ORIGIN (CONTRACT §5). Optimistic: it flips immediately, then reconciles with the
 * server's authoritative `{ favorited, favorites }`; it reverts on failure.
 */
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { StarIcon } from '../../components/icons';

export function FavoriteButton({
  identifier,
  initialFavorited,
  initialFavorites,
  showCount = false,
}: {
  identifier: string;
  initialFavorited: boolean;
  initialFavorites: number;
  showCount?: boolean;
}) {
  const [favorited, setFavorited] = useState(initialFavorited);
  const [favorites, setFavorites] = useState(initialFavorites);
  const [pending, startTransition] = useTransition();
  const [busy, setBusy] = useState(false);
  const router = useRouter();

  async function toggle() {
    if (busy) return;
    const next = !favorited;
    // Optimistic update.
    setFavorited(next);
    setFavorites((n) => Math.max(0, n + (next ? 1 : -1)));
    setBusy(true);
    try {
      const res = await fetch('/api/favorite', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier, favorite: next }),
      });
      if (res.status === 401) {
        // Session expired/absent — send the visitor to sign in, then back here.
        router.push(`/login?next=${encodeURIComponent(`/details/${identifier}`)}`);
        setFavorited(!next);
        setFavorites((n) => Math.max(0, n + (next ? -1 : 1)));
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { favorited: boolean; favorites: number };
      setFavorited(data.favorited);
      setFavorites(data.favorites);
      // Refresh server components (sidebar count) to stay consistent.
      startTransition(() => router.refresh());
    } catch {
      // Revert the optimistic change on any failure.
      setFavorited(!next);
      setFavorites((n) => Math.max(0, n + (next ? -1 : 1)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      className={`item-action${favorited ? ' is-fav' : ''}`}
      onClick={toggle}
      disabled={busy || pending}
      aria-pressed={favorited}
      title={favorited ? 'Remove from your favorites' : 'Add to your favorites'}
    >
      <StarIcon size={18} aria-hidden style={favorited ? { fill: 'currentColor' } : undefined} />
      <span>{favorited ? 'Favorited' : 'Favorite'}</span>
      {showCount ? <span className="fav-count">{favorites.toLocaleString('en-US')}</span> : null}
    </button>
  );
}
