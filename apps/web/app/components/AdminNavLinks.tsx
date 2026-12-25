'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { currentAdminLink, type AdminNavLink } from '../lib/admin-nav';

/** The row of staff links; the page being shown is marked. Which links exist is decided on the server. */
export function AdminNavLinks({ links }: { links: AdminNavLink[] }) {
  const current = currentAdminLink(links, usePathname() ?? '');
  return (
    <nav className="admin-nav" aria-label="Running this archive">
      {links.map((l) => (
        <Link key={l.href} href={l.href} className={l.href === current ? 'active' : undefined} aria-current={l.href === current ? 'page' : undefined}>
          {l.label}
        </Link>
      ))}
    </nav>
  );
}
