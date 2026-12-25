import { pageMetadata, pageTitle } from '../../lib/page-title';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { WaybackSearch } from '../../components/WaybackSearch';
import { WaybackCalendar } from '../../components/WaybackCalendar';
import { WaybackUrlExplorer } from '../../components/WaybackUrlExplorer';
import { WaybackSummary } from '../../components/WaybackSummary';
import { WaybackChanges } from '../../components/WaybackChanges';
import { WaybackSiteMap } from '../../components/WaybackSiteMap';
import { WaybackViewTabs, type WaybackView } from '../../components/WaybackViewTabs';
import { ReplayFrame } from '../../components/ReplayFrame';
import { fetchCapturesOf } from '../../lib/replay-shell';
import { replayTitleAddress } from '../../lib/replay-message';
import { classifyWaybackQuery, mergeSiteHits } from '../../lib/wayback-query';
import {
  fetchCaptures,
  fetchCollectionsOf,
  fetchSiteSearch,
  formatTs14,
  type CdxRow,
  type CollectionHit,
  fetchExclusion,
} from '../../lib/api';
import { WaybackSiteSearch } from '../../components/WaybackSiteSearch';
import {
  buildCalendar,
  buildSiteTree,
  buildSummary,
  buildUrlIndex,
} from '../../lib/wayback-views';
import {
  archivedQuery,
  browsePath,
  nearestCapture,
  parseBrowse,
  parseTimestampSegment,
  type ReplayModifier,
} from '../../lib/wayback';

export const dynamic = 'force-dynamic';

// One or more slashes: the router collapses the `//` of an address in the path to a single `/`.
const stripScheme = (u: string) => u.replace(/^https?:\/+/i, '');

function hostOf(url: string): string {
  return stripScheme(url).split('/')[0] ?? url;
}

const VIEWS: WaybackView[] = ['calendar', 'collections', 'changes', 'summary', 'sitemap', 'urls'];
/** Views that act on the exact URL (vs. the whole host). */
const PER_URL = new Set<WaybackView>(['calendar', 'collections', 'changes']);

function Hero({ initial }: { initial?: string }) {
  return (
    <section className="wb-hero">
      <div className="container">
        <div className="wayback-wordmark">
          <span className="wb">Wayback</span>
          <span className="mc">Machine</span>
        </div>
        <WaybackSearch initial={initial} />
      </div>
    </section>
  );
}

/** "example.com : Wayback Machine — Site": the address being looked at, when there is one. */
export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const segs = ((await params).slug ?? []).map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });
  const path = segs.slice(1).join('/');
  // An archived page: named exactly as the bar above it names it once the page has loaded and
  // after every link followed inside it (`replayTabTitle`), query included.
  const seg = parseBrowse(segs) ? null : parseTimestampSegment(segs[0] ?? '*');
  if (seg && seg.timestamp !== '*' && path) {
    const query = path.includes('?') ? '' : archivedQuery(await searchParams, false);
    return pageMetadata(pageTitle(replayTitleAddress(path + query), 'Wayback Machine'));
  }
  const address = stripScheme(path).replace(/\/?\*?$/, '');
  return pageMetadata(pageTitle(address || undefined, 'Wayback Machine'));
}

export default async function WaybackSlug({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug: slugArr } = await params;
  const query = await searchParams;
  const rawView = typeof query.view === 'string' ? query.view : undefined;
  const slug = slugArr ?? [];
  const segs = slug.map((s) => decodeURIComponent(s));
  // Browse forms first (`*`, `2005*`, `changes`, `sitemap`, …), then a snapshot timestamp.
  const browse = parseBrowse(segs);
  const seg = browse ? null : parseTimestampSegment(segs[0] ?? '*');
  const typed = (browse ? browse.rest : segs.slice(1)).join('/');
  const pathUrl = stripScheme(typed);
  // `?page=2` after an archived address is part of that address, not a setting of this page.
  // (This site's own links write the `?` into the path instead; such an address is complete.)
  // Only a browse page ever took `?view=` for itself.
  const legacyView = seg === null && (VIEWS as string[]).includes(rawView ?? '');
  const archived = pathUrl && !pathUrl.includes('?') ? archivedQuery(query, legacyView) : '';
  const rawUrl = pathUrl + archived;

  // A timestamp (optionally with a replay modifier) = a specific snapshot; otherwise a browse view.
  const isSnapshot = seg !== null && seg.timestamp !== '*';
  // `host*` (archive.org) or `host/*` = everything under that address.
  const isPrefix = !isSnapshot && rawUrl.endsWith('*');
  const url = isPrefix ? `${rawUrl.replace(/\/?\*$/, '')}/*` : rawUrl;
  const timestamp = seg?.timestamp ?? '*';
  const modifier: ReplayModifier = seg?.modifier ?? '';

  if (!url) {
    return (
      <>
        <Hero />
        <main className="content">
          <div className="container">
            <p className="notice">Enter a URL to browse its captures.</p>
          </div>
        </main>
      </>
    );
  }

  // Words, not a web address (`channel42`, `storm games`): list the archived sites whose address
  // contains them, as the Wayback Machine does. The site search takes one word at a time, so each
  // word is asked for and the lists are joined, sites matching the most words first.
  const asked = classifyWaybackQuery(typed + archived);
  if (asked.kind === 'keywords') {
    const found = await Promise.all(asked.words.map((word) => fetchSiteSearch(word)));
    const error = found.find((f) => f.error)?.error;
    const phrase = asked.words.join(' ') || pathUrl.trim().toLowerCase();
    return (
      <>
        <Hero initial={pathUrl} />
        <main className="content wb-browse">
          <div className="container">
            {error ? (
              <IndexError error={error} />
            ) : (
              <WaybackSiteSearch keyword={phrase} hits={mergeSiteHits(found.map((f) => f.results))} />
            )}
          </div>
        </main>
      </>
    );
  }

  // The exact URL the per-URL views act on; the host the host-wide views act on.
  const host = hostOf(isPrefix ? url.slice(0, -2) : url);
  const subjectUrl = isPrefix ? host : url;
  const year = browse?.year ?? null;
  // Old `?view=` addresses go to the archive.org-style ones.
  if (!isSnapshot && !archived && (VIEWS as string[]).includes(rawView ?? '')) {
    const v = rawView as WaybackView;
    redirect(browsePath(v, PER_URL.has(v) ? subjectUrl : host));
  }
  const view: WaybackView = browse?.view ?? (isPrefix ? 'urls' : 'calendar');

  // Snapshots don't use the browse tabs — they resolve one capture record.
  if (isSnapshot) {
    const snap = await fetchCapturesOf(url);
    const match = snap.error ? null : nearestCapture(timestamp, snap.rows);

    // Framed/rewritten replay (empty modifier) with a real capture → our branded replay frame,
    // rendered full-bleed (its own banner + a sandboxed replay-origin iframe, A-S4).
    if (match && (modifier === '' || modifier === 'nr_')) {
      return <ReplayFrame url={url} match={match} rows={snap.rows} asSent={modifier === 'nr_'} />;
    }

    // Nothing saved at this address: the same page `/web/*/<address>` shows for it.
    if (!snap.error && !match) {
      return (
        <>
          <Hero initial={url} />
          <main className="content wb-browse">
            <div className="container">
              <NeverSaved
                url={url}
                host={host}
                isPrefix={false}
                exclusion={await fetchExclusion(url)}
                under={(await fetchCaptures(`${host}/*`)).rows.length}
              />
            </div>
          </main>
        </>
      );
    }

    // id_/raw records stay on the index-record view (raw bytes are a DOWNLOAD-origin concern, not
    // framed here).
    return (
      <>
        <Hero initial={url} />
        <main className="content">
          <div className="container">
            {snap.error || !match ? (
              <IndexError error={snap.error ?? ''} />
            ) : (
              <SnapshotView url={url} modifier={modifier} match={match} />
            )}
          </div>
        </main>
      </>
    );
  }

  // Host-wide views query the prefix; per-URL views query the exact URL.
  const hostWide = !PER_URL.has(view);
  const result = await fetchCapturesOf(hostWide ? `${host}/*` : subjectUrl);

  return (
    <>
      <Hero initial={isPrefix ? `${host}/*` : url} />
      <main className="content wb-browse">
        <div className="container">
          <WaybackViewTabs calendarUrl={subjectUrl} host={host} active={view} year={year} />
          {result.error ? (
            <IndexError error={result.error} />
          ) : view === 'urls' ? (
            <WaybackUrlExplorer host={host} groups={buildUrlIndex(result.rows)} />
          ) : view === 'summary' ? (
            <WaybackSummary host={host} stats={buildSummary(result.rows)} />
          ) : view === 'sitemap' ? (
            <WaybackSiteMap host={host} tree={buildSiteTree(result.rows)} />
          ) : view === 'changes' ? (
            <WaybackChanges url={subjectUrl} rows={result.rows} />
          ) : view === 'collections' ? (
            <CollectionsView url={subjectUrl} hits={(await fetchCollectionsOf(subjectUrl)).results} />
          ) : (
            <CalendarView
              year={year}
              url={subjectUrl}
              rows={result.rows}
              host={host}
              isPrefix={isPrefix}
              exclusion={
                result.rows.length === 0
                  ? await fetchExclusion(subjectUrl.replace(/\/\*$/, '/'))
                  : { excluded: false, note: '' }
              }
              under={
                // Never captured: look one level wider (everything under the host), as archive.org
                // offers, so the miss page can say whether a deeper search would find anything.
                result.rows.length === 0 && !isPrefix
                  ? (await fetchCaptures(`${host}/*`)).rows.length
                  : 0
              }
            />
          )}
        </div>
      </main>
    </>
  );
}

function IndexError({ error }: { error: string }) {
  return (
    <p className="notice">
      The web archive is not answering right now. Please try again in a moment.
    </p>
  );
}

function CalendarView({
  year,
  url,
  rows,
  host,
  isPrefix,
  under,
  exclusion,
}: {
  /** This archive was asked to stop showing the address. */
  exclusion: { excluded: boolean; note: string };
  /** The year named in the address; null = the latest captured year. */
  year: number | null;
  url: string;
  rows: CdxRow[];
  host: string;
  isPrefix: boolean;
  /** Captures found under the whole host when this exact URL has none. */
  under: number;
}) {
  if (rows.length === 0) {
    return <NeverSaved url={url} host={host} isPrefix={isPrefix} under={under} exclusion={exclusion} />;
  }
  return <WaybackCalendar url={url} cal={buildCalendar(rows)} year={year} />;
}

/**
 * The page for an address this archive holds nothing of, whichever way it was asked for
 * (with `*` or with a date ahead of the address): what that means, where to look one level wider,
 * and the way to save it. An address the archive was asked to stop showing says that instead.
 */
function NeverSaved({
  url,
  host,
  isPrefix,
  under,
  exclusion,
}: {
  url: string;
  host: string;
  isPrefix: boolean;
  /** Captures found under the whole host. */
  under: number;
  /** This archive was asked to stop showing the address. */
  exclusion: { excluded: boolean; note: string };
}) {
  const plain = url.replace(/\/\*$/, '');
  if (exclusion.excluded) {
    return (
      <div className="wb-miss">
        <p className="wb-miss-title">This address has been excluded from this archive.</p>
        <p>
          Saved copies of it are not shown here, and new copies are not being saved.{' '}
          {exclusion.note
            ? null
            : 'This is usually because the site\u2019s owner asked for it.'}
        </p>
        {exclusion.note && (
          <p>
            <b>What the people running this archive say about it:</b> {exclusion.note}
          </p>
        )}
      </div>
    );
  }
  return (
    <div className="wb-miss">
      <p className="wb-miss-title">
        {isPrefix
          ? 'This archive has no captures under that address.'
          : 'This archive has not captured that URL.'}
      </p>
      {!isPrefix && (
        <p>
          {under > 0 ? (
            <>
              <Link href={browsePath('urls', host)}>
                See all {under.toLocaleString('en-US')} archived{' '}
                {under === 1 ? 'page' : 'pages'} under {host}
              </Link>
              .
            </>
          ) : (
            <>
              Nothing is archived under <Link href={browsePath('urls', host)}>{host}/*</Link> either.
            </>
          )}
        </p>
      )}
      <p>
        <Link className="btn btn-primary" href={`/save/${plain}`}>
          Save this URL
        </Link>
      </p>
      <p className="wb-miss-note">
        This archive only shows pages it has saved; it never loads them from the live web.
      </p>
    </div>
  );
}

/** The public collections holding captures of this URL, with how many and over what period.
 *  archive.org shows the same breakdown (its collections are crawl projects; here they are this
 *  instance's own WEB collections). */
function CollectionsView({ url, hits }: { url: string; hits: CollectionHit[] }) {
  return (
    <div className="wb-collections">
      <div className="breadcrumb">Collections holding</div>
      <h2 style={{ marginTop: 0, wordBreak: 'break-all' }}>{url}</h2>
      {hits.length === 0 ? (
        <p className="notice">No public collection holds captures of this address.</p>
      ) : (
        <table className="meta-table wb-url-table">
          <thead>
            <tr>
              <th>Collection</th>
              <th className="num">Captures</th>
              <th>From</th>
              <th>To</th>
            </tr>
          </thead>
          <tbody>
            {hits.map((h) => (
              <tr key={h.collection}>
                <td>{h.collection}</td>
                <td className="num">{h.captures.toLocaleString('en-US')}</td>
                <td>
                  <Link href={`/web/${h.first}/${url}`}>{formatTs14(h.first).slice(0, 10)}</Link>
                </td>
                <td>
                  <Link href={`/web/${h.last}/${url}`}>{formatTs14(h.last).slice(0, 10)}</Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function SnapshotView({
  url,
  modifier,
  match,
}: {
  url: string;
  modifier: ReplayModifier;
  /** The capture nearest the requested timestamp (resolved by the caller). */
  match: CdxRow;
}) {
  return (
    <>
      <div className="breadcrumb">
        Snapshot · <Link href={`/web/*/${url}`}>all captures of {url}</Link>
      </div>
      <h2 style={{ marginTop: 0, wordBreak: 'break-all' }}>{url}</h2>
      <p style={{ color: 'var(--ia-muted)' }}>
        Captured <b style={{ color: 'var(--ia-text)' }}>{formatTs14(match.timestamp)}</b> UTC ·{' '}
        {match.statuscode === '-' ? 'revisit' : `HTTP ${match.statuscode}`} · {match.mimetype} ·{' '}
        {match.length} B
      </p>
      <p className="notice">
        {modifier === 'id_'
          ? 'The id_ modifier requests the raw original record (no rewriting). '
          : null}
        This capture cannot be displayed here; the details above are what this archive holds about
        it.
      </p>
    </>
  );
}
