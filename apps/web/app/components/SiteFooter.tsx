import Link from 'next/link';
import type { Branding } from '../lib/branding';

export function SiteFooter({ branding, removalRequests = false }: { branding: Branding; removalRequests?: boolean }) {
  return (
    <footer className="site-footer">
      <div className="container rows">
        <span>
          {branding.siteName} — {branding.tagline} <Link href="/about">About</Link> ·{' '}
          <Link href="/web">Wayback</Link> · <Link href="/search">Search</Link>
          {removalRequests && (
            <>
              {' · '}
              <Link href="/removal-request">Removal requests</Link>
            </>
          )}
        </span>
        <span>{branding.footerNote}</span>
      </div>
    </footer>
  );
}
