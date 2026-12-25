/**
 * The links shown across the top of every page for the people who run the archive
 * (Administration, Moderation, Import). Pure and free of imports: the server decides which links
 * a role gets, the browser only marks the page it is on.
 *
 * A NEW staff page gets the links by living under `app/admin/` (its layout draws them); add its
 * link to `ADMIN_NAV` here. The links only save a click: every page checks the role again itself.
 */
export interface AdminNavLink {
  label: string;
  href: string;
}

const ADMINS = ['owner', 'admin'] as const;
const MODERATORS = ['owner', 'admin', 'moderator'] as const;

const ADMIN_NAV: ReadonlyArray<AdminNavLink & { roles: readonly string[] }> = [
  { label: 'Users', href: '/admin', roles: ADMINS },
  { label: 'Items', href: '/admin/items', roles: ADMINS },
  { label: 'Web sites', href: '/admin/sites', roles: ADMINS },
  { label: 'Storage', href: '/admin/storage', roles: ADMINS },
  { label: 'Activity', href: '/admin/activity', roles: ADMINS },
  { label: 'Email', href: '/admin/email', roles: ADMINS },
  { label: 'Moderation', href: '/moderation', roles: MODERATORS },
  { label: 'Import', href: '/import', roles: ADMINS },
];

/** The links this role may open, in order. Nobody but staff gets any. */
export function adminNavLinks(role: string | null | undefined): AdminNavLink[] {
  if (!role) return [];
  return ADMIN_NAV.filter((l) => l.roles.includes(role)).map(({ label, href }) => ({ label, href }));
}

/** The link for the page at `pathname`: the longest one the address starts with. */
export function currentAdminLink(links: readonly AdminNavLink[], pathname: string): string | null {
  const path = pathname.replace(/\/+$/, '') || '/';
  let best: string | null = null;
  for (const l of links) {
    const hit = l.href === '/admin' ? path === '/admin' : path === l.href || path.startsWith(`${l.href}/`);
    if (hit && (best === null || l.href.length > best.length)) best = l.href;
  }
  return best;
}
