import Link from 'next/link';
import { browsePath, type BrowseView } from '../lib/wayback';

export type WaybackView = BrowseView;

/** The archive.org row of capture views above a browse page:
 *  Calendar · Collections · Changes · Summary · Site Map · URLs, at archive.org's addresses
 *  (see `browsePath`). Calendar/Collections/Changes act on `calendarUrl`; Summary/Site Map/URLs on
 *  the host. The selected calendar year carries over to Collections, as on archive.org. */
export function WaybackViewTabs({
  calendarUrl,
  host,
  active,
  year,
}: {
  calendarUrl: string;
  host: string;
  active: WaybackView;
  year?: number | null;
}) {
  const tabs: { view: WaybackView; label: string; href: string }[] = [
    { view: 'calendar', label: 'Calendar', href: browsePath('calendar', calendarUrl, year) },
    { view: 'collections', label: 'Collections', href: browsePath('collections', calendarUrl, year) },
    { view: 'changes', label: 'Changes', href: browsePath('changes', calendarUrl) },
    { view: 'summary', label: 'Summary', href: browsePath('summary', host) },
    { view: 'sitemap', label: 'Site Map', href: browsePath('sitemap', host) },
    { view: 'urls', label: 'URLs', href: browsePath('urls', host) },
  ];

  return (
    <nav className="wb-tabs" aria-label="Capture views">
      {tabs.map((t) => (
        <Link key={t.view} href={t.href} className={t.view === active ? 'active' : ''}>
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
