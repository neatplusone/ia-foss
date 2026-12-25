import { pageMetadata, pageTitle } from '../lib/page-title';
import { WaybackSearch } from '../components/WaybackSearch';
import { SavePageNow } from '../components/SavePageNow';

/** Wayback homepage — browse archived captures and save new ones. Capture lists and
 *  single snapshots live under /web via the [...slug] route. */
export function generateMetadata() {
  return pageMetadata(pageTitle('Wayback Machine'));
}

export default function WaybackLanding() {
  return (
    <>
      <section className="wb-hero">
        <div className="container">
          <div className="wayback-wordmark">
            <span className="wb">Wayback</span>
            <span className="mc">Machine</span>
          </div>
          <WaybackSearch />
          <p className="wb-hero-tagline">Browse the web archive — see how a page looked over time.</p>
          <p className="wb-hero-tagline wb-hero-tip">
            Tip: add <code>/*</code> after a site’s address (for example <code>example.org/*</code>) to
            list every saved page of that site.
          </p>
        </div>
      </section>

      <main className="content">
        <div className="container" style={{ maxWidth: 720 }}>
          <SavePageNow />
        </div>
      </main>
    </>
  );
}
