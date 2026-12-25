import Link from 'next/link';
import type { ReactNode } from 'react';

/**
 * Shared frame for the owner pages (`/edit/{id}`, `/manage/{id}`, `/history/{id}` — archive.org's URLs): a breadcrumb back to the item, the
 * three-way tab strip, then the page body. Server component — no client state.
 */
export function OwnerShell({
  identifier,
  title,
  active,
  staff = false,
  children,
}: {
  identifier: string;
  title: string;
  active: 'edit' | 'manage' | 'history';
  /** The viewer is staff changing someone else's item: say so, and that it is recorded. */
  staff?: boolean;
  children: ReactNode;
}) {
  const base = `/details/${encodeURIComponent(identifier)}`;
  const tabs: { key: typeof active; label: string }[] = [
    { key: 'edit', label: 'Edit' },
    { key: 'manage', label: 'Manage' },
    { key: 'history', label: 'History' },
  ];
  return (
    <main className="content">
      <div className="container owner-page">
        <p className="breadcrumb">
          <Link href={base}>← Back to item</Link>
        </p>
        <h1 className="owner-title">{title}</h1>
        <p className="owner-id">
          <code>{identifier}</code>
        </p>
        <nav className="detail-tabs" aria-label="Item management">
          {tabs.map((t) => (
            <Link
              key={t.key}
              href={`/${t.key}/${encodeURIComponent(identifier)}`}
              className={active === t.key ? 'active' : ''}
            >
              {t.label}
            </Link>
          ))}
        </nav>
        {staff && (
          <p className="notice" role="note">
            This is not your upload. You can change it because you help run this archive; what you change is recorded under
            your name.
          </p>
        )}
        {children}
      </div>
    </main>
  );
}
