import { getPrincipal } from '../lib/roles';
import { adminNavLinks } from '../lib/admin-nav';
import { AdminNavLinks } from './AdminNavLinks';

/**
 * The staff links above a page: Users, Items, Storage, Activity, Email, Moderation, Import — only
 * those the signed-in person's role may open, and nothing at all for anyone else. Drawn by the
 * layouts of `/admin`, `/moderation` and `/import`, so every page under them has it.
 */
export async function AdminNav() {
  const principal = await getPrincipal().catch(() => null);
  const links = adminNavLinks(principal?.role);
  if (links.length === 0) return null;
  return (
    <div className="container admin-nav-wrap">
      <AdminNavLinks links={links} />
    </div>
  );
}
