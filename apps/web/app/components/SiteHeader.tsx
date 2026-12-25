'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ChevronDown, UserRound } from 'lucide-react';
import { ColumnsLogo, HeartIcon, MenuIcon, UploadIcon } from './icons';
import { HeaderSearch } from './HeaderSearch';
import { MEDIA_TYPES } from '../lib/media';
import type { Branding } from '../lib/branding';
import { useSession } from '../lib/auth-client';
import { accountMenuItems } from '../lib/account-menu';

/** The six media types archive.org surfaces in its top bar (web, texts, video, audio,
 *  software, images), in that order. */
const NAV_TYPES = ['web', 'texts', 'movies', 'audio', 'software', 'image']
  .map((key) => MEDIA_TYPES.find((m) => m.key === key)!)
  .filter(Boolean);

interface SubLink {
  label: string;
  href: string;
}

/** Dropdown contents for a media type. "Browse all" filters search by mediatype; Top
 *  (sort=-downloads) and Most recent (sort=-publicdate) carry IA-style `sort` params the
 *  ITEMS search honors. Web also links straight to the Wayback Machine and Save Page Now.
 *  (IA's "Featured"/week ordering needs a curation/weekly-stats signal we don't collect yet.) */
function subLinks(key: string): SubLink[] {
  const base = `/search?mediatype=${key}`;
  const common: SubLink[] = [
    { label: `Browse all`, href: base },
    { label: 'Top', href: `${base}&sort=-downloads` },
    { label: 'Most recent', href: `${base}&sort=-publicdate` },
  ];
  if (key === 'web') {
    // Saved web pages live in the Wayback Machine, not among the items, so there is nothing
    // for "Browse all" to list.
    return [
      { label: 'Wayback Machine', href: '/web' },
      { label: 'Save Page Now', href: '/save' },
    ];
  }
  return common;
}

/**
 * The member's profile picture in the top bar, as on archive.org; a plain figure when they have
 * none (or it does not load). The picture comes from `/avatar/{handle}`, which only ever sends a
 * checked image — the stored value itself is never put into the page.
 */
function AccountPicture({
  user,
}: {
  user: { username?: string | null; image?: string | null };
}) {
  const [broken, setBroken] = useState(false);
  const handle = user.username?.trim();
  if (!handle || !user.image || broken) {
    return <UserRound size={20} className="account-picture none" aria-hidden />;
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      className="account-picture"
      src={`/avatar/${encodeURIComponent(handle)}?v=${user.image.length}`}
      alt=""
      width={28}
      height={28}
      onError={() => setBroken(true)}
    />
  );
}

export function SiteHeader({
  branding,
  openRegistration,
  favoritesEnabled,
  listsEnabled,
}: {
  branding: Branding;
  openRegistration: boolean;
  /** Whether the Favorites profile tab exists (IA_STATS_FAVORITES) — gates the "My favorites"
   *  item in the username dropdown so it never points at a tab the instance doesn't surface. */
  favoritesEnabled: boolean;
  /** Whether people can keep lists here (the owner-only Lists tab on a profile). */
  listsEnabled: boolean;
}) {
  // Which dropdown is expanded: a media-type key ('web', 'texts', …) OR the special 'account' key
  // for the signed-in username menu. Sharing one state means the existing outside-click / Escape /
  // closeAll wiring closes the account menu too, with no extra listeners.
  const [open, setOpen] = useState<string | null>(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const headerRef = useRef<HTMLElement>(null);

  // Current session (read client-side from the same-origin /api/auth/get-session). While the
  // session is still loading the header renders the signed-out links, which matches the
  // server-rendered HTML (no session knowledge there) — avoiding a hydration mismatch — then
  // swaps to the signed-in controls once the session resolves.
  const { data: session } = useSession();
  const user = session?.user;

  // Close menus on outside click and on Escape.
  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      const target = e.target as Element | null;
      // A click anywhere but the search closes it, and the bar is whole again (archive.org).
      if (!target?.closest?.('.header-search')) setSearching(false);
      if (headerRef.current && !headerRef.current.contains(target)) {
        setOpen(null);
        setMobileOpen(false);
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setOpen(null);
        setMobileOpen(false);
        setSearching(false);
      }
    }
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  function closeAll() {
    setOpen(null);
    setMobileOpen(false);
  }

  return (
    <header className={`site-header${searching ? ' searching' : ''}`} ref={headerRef}>
      <div className="container bar">
        <button
          className="icon-btn hamburger"
          aria-label="Menu"
          aria-expanded={mobileOpen}
          aria-controls="site-mediabar"
          onClick={() => {
            setSearching(false);
            setMobileOpen((v) => !v);
          }}
        >
          <MenuIcon />
        </button>
        <Link
          href="/"
          className="brand"
          aria-label={`${branding.siteName} home`}
          onClick={closeAll}
        >
          {branding.logoUrl ? (
            // Operator-supplied logo (IA_SITE_LOGO_URL). eslint-disable: a runtime-configured,
            // possibly-remote URL can't use next/image's build-time domain allowlist.
            // eslint-disable-next-line @next/next/no-img-element
            <img className="logo" src={branding.logoUrl} alt="" />
          ) : (
            <ColumnsLogo className="logo" style={{ color: '#fff' }} />
          )}
          <span className="wordmark">
            <b>{branding.siteName}</b>
          </span>
        </Link>
        <span className="header-spacer" />
        <nav className="header-actions">
          <Link href="/donate" className="icon-btn heart" aria-label="Donate">
            <HeartIcon />
          </Link>
          <HeaderSearch
            open={searching}
            setOpen={(on) => {
              setSearching(on);
              if (on) closeAll();
            }}
          />
          <Link
            href="/upload"
            className="icon-btn upload"
            aria-label="Upload"
            title="Upload"
            onClick={closeAll}
          >
            <UploadIcon />
          </Link>
          {user ? (
            <div className={`account-menu-wrap${open === 'account' ? ' expanded' : ''}`}>
              <button
                type="button"
                className="auth-link account-trigger"
                aria-haspopup="true"
                aria-expanded={open === 'account'}
                title={`${user.email} — your profile and settings`}
                onClick={() => setOpen((cur) => (cur === 'account' ? null : 'account'))}
              >
                <AccountPicture user={user} />
                <span className="account-name">{user.name || user.email}</span>
                <ChevronDown size={14} className="mt-caret" aria-hidden />
              </button>
              {open === 'account' && (
                <div className="mt-menu account-menu" role="menu" aria-label="Account">
                  {accountMenuItems(user, { favoritesEnabled, listsEnabled }).map((item) => (
                    <Link
                      key={`${item.label}:${item.href}`}
                      href={item.href}
                      role="menuitem"
                      onClick={closeAll}
                    >
                      {item.label}
                    </Link>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <>
              {openRegistration ? (
                <Link href="/signup" className="auth-link signup" onClick={closeAll}>
                  Sign&nbsp;up
                </Link>
              ) : null}
              <Link href="/login" className="auth-link login" onClick={closeAll}>
                Log&nbsp;in
              </Link>
              {/* A phone has no room for the links: a figure opens them, as on archive.org. */}
              <div
                className={`account-menu-wrap guest-menu-wrap${open === 'account' ? ' expanded' : ''}`}
              >
                <button
                  type="button"
                  className="auth-link account-trigger"
                  aria-label="Sign up or log in"
                  aria-haspopup="true"
                  aria-expanded={open === 'account'}
                  onClick={() => setOpen((cur) => (cur === 'account' ? null : 'account'))}
                >
                  <UserRound size={20} className="account-picture none" aria-hidden />
                </button>
                {open === 'account' && (
                  <div className="mt-menu account-menu" role="menu" aria-label="Account">
                    {openRegistration ? (
                      <Link href="/signup" role="menuitem" onClick={closeAll}>
                        Sign up for free
                      </Link>
                    ) : null}
                    <Link href="/login" role="menuitem" onClick={closeAll}>
                      Log in
                    </Link>
                  </div>
                )}
              </div>
            </>
          )}
        </nav>
      </div>

      <div className={`mediabar-wrap${mobileOpen ? ' open' : ''}`} id="site-mediabar">
        <div className="container">
          <nav className="mediabar" aria-label="Media types">
            {NAV_TYPES.map((mt) => {
              const expanded = open === mt.key;
              return (
                <div className={`mt-item${expanded ? ' expanded' : ''}`} key={mt.key}>
                  <button
                    className="mt-btn"
                    aria-haspopup="true"
                    aria-expanded={expanded}
                    onClick={() => setOpen((cur) => (cur === mt.key ? null : mt.key))}
                  >
                    <mt.Icon size={17} style={{ color: mt.color }} aria-hidden />
                    <span>{mt.label}</span>
                    <ChevronDown size={14} className="mt-caret" aria-hidden />
                  </button>
                  {expanded && (
                    <div className="mt-menu" role="menu" aria-label={mt.label}>
                      {subLinks(mt.key).map((s) => (
                        <Link key={s.label} href={s.href} role="menuitem" onClick={closeAll}>
                          {s.label}
                        </Link>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </nav>
        </div>
      </div>
    </header>
  );
}
