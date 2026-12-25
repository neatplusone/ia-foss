import Link from 'next/link';
import { pageMetadata, pageTitle } from '../lib/page-title';
import { removalRequestsEnabled } from '../lib/removal-requests';
import { RemovalRequestForm } from './RemovalRequestForm';

export function generateMetadata() {
  return pageMetadata(pageTitle('Ask for a saved page to be removed'));
}
export const dynamic = 'force-dynamic';

/** Anyone may ask for saved web pages to stop being shown. The request is read by a person. */
export default async function RemovalRequestPage({
  searchParams,
}: {
  searchParams?: Promise<{ url?: string }>;
}) {
  const sp = (await searchParams) ?? {};
  const address = typeof sp.url === 'string' ? sp.url.slice(0, 2000) : '';
  return (
    <main className="content">
      <div className="container" style={{ maxWidth: 720 }}>
        <div className="breadcrumb">
          <Link href="/web">Wayback</Link> · Removal request
        </div>
        <h1 style={{ marginTop: 0 }}>Ask for a saved page to be removed</h1>
        {removalRequestsEnabled() ? (
          <>
            <p style={{ color: 'var(--ia-muted)' }}>
              If this archive shows a saved copy of a web page that should not be shown — your
              own site, or a page with personal information about you — you can ask for it to be
              taken out of view here. A person reads every request. Nothing changes until they
              have decided, and you do not need an account.
            </p>
            <RemovalRequestForm address={address} />
          </>
        ) : (
          <p className="notice">
            This archive does not take removal requests through a form. Please contact the people
            who run it directly.
          </p>
        )}
      </div>
    </main>
  );
}
