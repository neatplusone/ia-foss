import { removalRequestsEnabled } from './lib/removal-requests';
import type { Metadata } from 'next';
import './globals.css';
import { SiteHeader } from './components/SiteHeader';
import { SiteFooter } from './components/SiteFooter';
import { ScrollbarWidth } from './components/ScrollbarWidth';
import { getBranding } from './lib/branding';
import { isOpenRegistration } from './lib/session';
import { getStatsToggles, listsEnabled } from './lib/stats';

// Render the shell dynamically so instance branding (getBranding reads env) applies at RUNTIME
// — an operator sets IA_SITE_NAME/IA_SITE_LOGO_URL/… and restarts, no rebuild needed.
export const dynamic = 'force-dynamic';

/** The default for any page that does not name itself: this archive's own name and tagline. */
export function generateMetadata(): Metadata {
  const { siteName, tagline } = getBranding();
  return { title: siteName, description: tagline, openGraph: { siteName, title: siteName, description: tagline } };
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const branding = getBranding();
  const openRegistration = isOpenRegistration();
  const favoritesEnabled = getStatsToggles().favorites;
  return (
    <html lang="en">
      <body>
        <ScrollbarWidth />
        <div className="page">
          <SiteHeader
            branding={branding}
            openRegistration={openRegistration}
            favoritesEnabled={favoritesEnabled}
            listsEnabled={listsEnabled()}
          />
          {children}
          <SiteFooter branding={branding} removalRequests={removalRequestsEnabled()} />
        </div>
      </body>
    </html>
  );
}
