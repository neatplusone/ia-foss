/**
 * The signed-in user's header dropdown (the menu that opens when you click your name in
 * SiteHeader). archive.org's lists My uploads · My loans · My favorites · My lists · My collections
 * · My web archives · Account settings · Get help · Log out. Ours, in the same order:
 *
 *   - My uploads       → the profile (`/details/@{handle}`)
 *   - My favorites     → its Favorites tab, when favorites are on here
 *   - My lists         → its Lists tab, when lists are on here
 *   - My collections   → its Collections tab
 *   - My web archives  → its Web archive tab
 *   - Account settings → `/account/settings`
 *   - Administration / Moderation, for the people who run the archive
 *   - Log out
 *
 * Left out because nothing stands behind them here: My loans, Get help.
 *
 * An account that has no page address yet gets the same menu. Its links go through `/account`,
 * which gives the account an address (taken from its name) and then opens the page asked for;
 * the address can be changed in Account settings.
 *
 * Pure + dependency-free so it unit-tests without a DOM or a session, and so the client header and a
 * test import the same source of truth.
 */
export interface AccountMenuItem {
  label: string;
  href: string;
}

/** The slice of the session user this menu reads. `username` is the public @handle, if any. */
export interface AccountMenuUser {
  username?: string | null;
  /** The role as the session remembers it. Only decides which LINKS show; each page checks again. */
  role?: string | null;
}

export interface AccountMenuOptions {
  /** Whether the Favorites profile tab exists on this instance (IA_STATS_FAVORITES). */
  favoritesEnabled: boolean;
  /** Whether people can keep lists on this instance. */
  listsEnabled?: boolean;
}

export function accountMenuItems(
  user: AccountMenuUser,
  opts: AccountMenuOptions = { favoritesEnabled: false },
): AccountMenuItem[] {
  const handle = user.username?.trim();
  const to = (tab?: string) =>
    handle
      ? `/details/@${handle}${tab ? `?tab=${tab}` : ''}`
      : `/account${tab ? `?tab=${tab}` : ''}`;
  const items: AccountMenuItem[] = [{ label: 'My uploads', href: to() }];
  if (opts.favoritesEnabled) items.push({ label: 'My favorites', href: to('favorites') });
  if (opts.listsEnabled) items.push({ label: 'My lists', href: to('lists') });
  items.push({ label: 'My collections', href: to('collections') });
  items.push({ label: 'My web archives', href: to('web-archive') });

  items.push({ label: 'Account settings', href: '/account/settings' });
  if (user.role === 'owner' || user.role === 'admin') {
    items.push({ label: 'Administration', href: '/admin' });
  }
  if (user.role === 'owner' || user.role === 'admin' || user.role === 'moderator') {
    items.push({ label: 'Moderation', href: '/moderation' });
  }
  items.push({ label: 'Log out', href: '/logout' });
  return items;
}
