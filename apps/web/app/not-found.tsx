import Link from 'next/link';
import { pageMetadata, pageTitle } from './lib/page-title';

export function generateMetadata() {
  return pageMetadata(pageTitle('Page not found'));
}

/**
 * Any address this site does not have (archive.org's "Page not found"). Rendered inside the root
 * layout, so the header and footer stay, and served with a real HTTP 404. A missing item has its
 * own page: `details/[identifier]/not-found.tsx`.
 */
export default function NotFound() {
  return (
    <main className="content">
      <div className="container">
        <div className="page-missing">
          <h1>Page not found</h1>
          <p>We&apos;re sorry, the page you have requested is not available.</p>
          <p className="page-missing-links">
            <Link href="/">Go to the home page</Link>
            <span aria-hidden> · </span>
            <Link href="/search">Search this archive</Link>
          </p>
        </div>
      </div>
    </main>
  );
}
