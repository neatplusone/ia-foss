import { redirect } from 'next/navigation';
import { getSession } from '../lib/session';
import { ensureHandle } from '../lib/auto-handle';

/**
 * `/account` (archive.org parity). On archive.org `https://archive.org/account` redirects to the
 * signed-in user's PROFILE, not to settings. We mirror that, and `?tab=` opens one of its tabs
 * (favorites, lists, collections, web-archive); the menu under your name links here when the
 * account has no page address yet.
 *
 *   - signed in → their profile `/details/@{handle}`. An account with no page address is given
 *     one from its name first (see lib/auto-handle), so nobody has to choose one before they
 *     can see their own uploads.
 *   - signed out → `/login`
 *
 * SERVER component; `force-dynamic` because the destination depends on the per-request session.
 */
export const dynamic = 'force-dynamic';

const TABS = new Set(['favorites', 'lists', 'collections', 'web-archive', 'reviews']);

export default async function AccountPage({
  searchParams,
}: {
  searchParams?: Promise<{ tab?: string }>;
}) {
  const session = await getSession();
  const user = session?.user;
  if (!user) redirect('/login?next=/account');

  const asked = ((await searchParams) ?? {}).tab ?? '';
  const tab = TABS.has(asked) ? `?tab=${asked}` : '';
  // The session can lag behind (an address set a moment ago), so ask the database.
  const handle = await ensureHandle(user.id).catch(() => null);
  redirect(handle ? `/details/@${handle}${tab}` : '/account/settings');
}
