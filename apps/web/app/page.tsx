import Link from 'next/link';
import { WaybackSearch } from './components/WaybackSearch';
import { SiteSearch } from './components/SiteSearch';
import { ResultCard } from './components/ResultCard';
import { ColumnsLogo } from './components/icons';
import { MEDIA_TYPES } from './lib/media';
import { getBranding } from './lib/branding';
import { fetchSearch, fetchWebCaptureCount, thumbnailUrl } from './lib/api';

/**
 * Whether to offer "Import from archive.org" to this visitor: only someone who may import (the
 * same rule the import page applies). A visitor with no sign-in cookie is answered without any
 * account lookup, so the page stays cheap for them; any failure simply hides the link.
 */
async function viewerMayImport(): Promise<boolean> {
  try {
    const { cookies } = await import('next/headers');
    const signedIn = (await cookies()).getAll().some((c) => c.name.endsWith('.session_token'));
    if (!signedIn) return false;
    const { requireImporter } = await import('./lib/roles');
    return (await requireImporter()) !== null;
  } catch {
    return false;
  }
}

export default async function HomePage() {
  const { siteName } = getBranding();
  // Recently added items (IA `sort=-addeddate`). Best-effort: an empty/unreachable ITEMS engine
  // just hides the section. Image items get a real thumbnail via /services/img (see ResultCard).
  const [{ docs: recent, facets }, mayImport, webCaptures] = await Promise.all([
    fetchSearch('', '', '-addeddate', { noDescription: true, facets: true }),
    viewerMayImport(),
    fetchWebCaptureCount(),
  ]);
  // How many items of each kind there are, under its tile (archive.org: 53M, 1T). The Web tile
  // counts saved web pages, which the web archive holds, not items.
  const counts = new Map((facets ?? []).map((f) => [f.mediatype, f.count]));
  if (webCaptures !== null) counts.set('web', webCaptures);
  const short = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
  return (
    <>
      {/* Web archive — search the Wayback by URL */}
      <section className="hero">
        <div className="container">
          <p className="tagline">Browse the web archive — see how a page looked over time.</p>
          <div className="wayback-card">
            <div className="wayback-wordmark">
              <span className="wb">Wayback</span>
              <span className="mc">Machine</span>
            </div>
            <WaybackSearch />
            <div className="wayback-links">
              {mayImport && (
                <>
                  <Link href="/import">Import from archive.org</Link>
                  <span aria-hidden>·</span>
                </>
              )}
              <Link href="/save">Save a page</Link>
            </div>
          </div>
        </div>
      </section>

      <main className="content">
        <div className="container">
          <div className="intro">
            <ColumnsLogo className="emblem" />
            <h1>
              {siteName} is a library of web captures, texts, video, audio, software and more — an
              archive you can run yourself.
            </h1>
          </div>

          {/* File/library archive — keyword search over items */}
          <section className="library-search" aria-label="Search the library">
            <h2>Search the library</h2>
            <p className="sub">Texts, video, audio, software, images and data.</p>
            <SiteSearch />
          </section>

          <div className="media-grid">
            {MEDIA_TYPES.map((m) => (
              <Link
                key={m.key}
                href={m.key === 'web' ? '/web' : `/search?mediatype=${m.key}`}
                className="media-tile"
              >
                <span className="glyph" style={{ background: m.color }}>
                  <m.Icon size={22} />
                </span>
                <span className="label">{m.label}</span>
                {counts.get(m.key) ? (
                  <span className="count" title={`${counts.get(m.key)!.toLocaleString('en-US')} ${m.key === 'web' ? (counts.get(m.key) === 1 ? 'saved page' : 'saved pages') : counts.get(m.key) === 1 ? 'item' : 'items'}`}>
                    {short.format(counts.get(m.key)!)}
                  </span>
                ) : null}
              </Link>
            ))}
          </div>

          {recent.length > 0 && (
            <section className="recent" aria-label="Recently added">
              <div className="recent-head">
                <h2>Recently added</h2>
                <Link href="/search?sort=-addeddate">See all →</Link>
              </div>
              <div className="results-grid">
                {recent.slice(0, 12).map((d) => (
                  <ResultCard
                    key={d.identifier}
                    item={{ ...d, thumbUrl: thumbnailUrl(d.identifier) }}
                  />
                ))}
              </div>
            </section>
          )}
        </div>
      </main>
    </>
  );
}
