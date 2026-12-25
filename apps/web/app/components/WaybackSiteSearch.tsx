import Link from 'next/link';
import { AppWindow, Film, Image as ImageIcon, Volume2 } from 'lucide-react';
import type { SiteSearchHit } from '../lib/api';
import { hostParts, searchWords } from '../lib/wayback-query';

const n = (v: number) => v.toLocaleString('en-US');

/** Bold the matched parts of the host, as archive.org does (`http://`**channel42**`.com/`): every
 *  word of the search, wherever it stands in the name. */
function HostName({ host, keyword }: { host: string; keyword: string }) {
  const parts = hostParts(host, searchWords(keyword));
  return (
    <>
      {parts.map((p, i) => (p.hit ? <strong key={i}>{p.text}</strong> : <span key={i}>{p.text}</span>))}
    </>
  );
}

/**
 * Wayback keyword search results (archive.org: a query that is not a URL lists matching sites).
 * One row per archived host: its address, per-type capture counts, the total with the year range,
 * and a link to everything archived under it. Matches host NAMES only; no screenshots.
 */
export function WaybackSiteSearch({ keyword, hits }: { keyword: string; hits: SiteSearchHit[] }) {
  if (hits.length === 0) {
    return (
      <div className="wb-miss">
        <h2 className="wb-miss-title">No archived sites match &ldquo;{keyword}&rdquo;.</h2>
        <p className="wb-miss-note">
          Keyword search looks at site addresses only. To look up a page, enter its full address,
          for example <code>example.com/page</code>.
        </p>
      </div>
    );
  }
  return (
    <>
      <p className="wb-site-count">
        {n(hits.length)} archived {hits.length === 1 ? 'site matches' : 'sites match'} &ldquo;
        {keyword}&rdquo;
      </p>
      <ul className="wb-site-list">
        {hits.map((h) => {
          const href = `/web/*/${h.host}`;
          const y1 = h.first.slice(0, 4);
          const y2 = h.last.slice(0, 4);
          return (
            <li key={h.host} className="wb-site">
              <Link href={href} className="wb-site-url">
                http://
                <HostName host={h.host} keyword={keyword} />/
              </Link>
              <div className="wb-site-types">
                <span title="Web pages">
                  <AppWindow size={15} aria-hidden /> {n(h.pages)}
                </span>
                <span title="Images">
                  <ImageIcon size={15} aria-hidden /> {n(h.images)}
                </span>
                <span title="Audio">
                  <Volume2 size={15} aria-hidden /> {n(h.audio)}
                </span>
                <span title="Video">
                  <Film size={15} aria-hidden /> {n(h.video)}
                </span>
              </div>
              <div className="wb-site-meta">
                <Link href={href}>
                  <strong>{n(h.captures)}</strong> {h.captures === 1 ? 'capture' : 'captures'}
                </Link>{' '}
                {y1 === y2 ? (
                  <>
                    in <strong>{y1}</strong>
                  </>
                ) : (
                  <>
                    from <strong>{y1}</strong> to <strong>{y2}</strong>
                  </>
                )}
                <span className="wb-site-sep" aria-hidden>
                  |
                </span>
                <Link href={`/web/summary/${h.host}`}>Site stats</Link>
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}
