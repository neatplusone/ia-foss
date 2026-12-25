import Link from 'next/link';
import { WaybackSearch } from '../../../components/WaybackSearch';
import { ReplaySandboxFrame } from '../../../components/ReplaySandboxFrame';
import { DiffSelectors } from '../../../components/DiffSelectors';
import {
  fetchCaptures,
  fetchDiffText,
  formatTs14,
  replayFrameSrc,
  type CdxRow,
  type DiffSegment,
  type DiffTextResult,
} from '../../../lib/api';
import { buildDiffOptions } from '../../../lib/wayback-views';
import { nearestCapture } from '../../../lib/wayback';

// A specific two-capture comparison is never cacheable (it reads live capture bytes server-side).
export const dynamic = 'force-dynamic';

const stripScheme = (u: string) => u.replace(/^https?:\/\//i, '');

/** `YYYYMMDDhhmmss` → `YYYY-MM-DD` (UTC). Length-based, no regex literal (TSX-parser safe). */
function fmtDay(ts: string): string {
  return ts.length >= 8 ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}` : ts;
}

function Shell({ initial, children }: { initial?: string; children: React.ReactNode }) {
  return (
    <>
      <section className="wb-hero">
        <div className="container">
          <div className="wayback-wordmark">
            <span className="wb">Wayback</span>
            <span className="mc">Machine</span>
          </div>
          <WaybackSearch initial={initial} />
        </div>
      </section>
      <main className="content wb-browse">
        <div className="container">{children}</div>
      </main>
    </>
  );
}

export default async function WaybackDiff({
  params,
}: {
  params: Promise<{ slug: string[] }>;
}) {
  const { slug: slugArr } = await params;
  const slug = slugArr ?? [];
  // The route is /web/diff/{a}/{b}/{url...}; keep only the 14-digit timestamp of each ts segment
  // (tolerant of a stray modifier) and rejoin the rest as the URL, same decode as the catch-all.
  const aReq = (slug[0] ?? '').replace(/\D/g, '').slice(0, 14);
  const bReq = (slug[1] ?? '').replace(/\D/g, '').slice(0, 14);
  const url = stripScheme(slug.slice(2).map(decodeURIComponent).join('/'));

  if (!url || !aReq || !bReq) {
    return (
      <Shell initial={url || undefined}>
        <p className="notice">
          A comparison needs two capture timestamps and a URL, e.g.{' '}
          <code>/web/diff/{'{from}'}/{'{to}'}/example.com</code>. Pick two captures from the{' '}
          <b>Changes</b> tab to compare them.
        </p>
      </Shell>
    );
  }

  const snap = await fetchCaptures(url);
  if (snap.error) {
    return (
      <Shell initial={url}>
        <DiffHeader url={url} rows={[]} />
        <p className="notice">The web archive is not answering right now. Please try again in a moment.</p>
      </Shell>
    );
  }

  const options = buildDiffOptions(snap.rows);
  const matchA = nearestCapture(aReq, snap.rows);
  const matchB = nearestCapture(bReq, snap.rows);

  if (!matchA || !matchB) {
    return (
      <Shell initial={url}>
        <DiffHeader url={url} rows={snap.rows} />
        <p className="notice">No captures found for this URL, so there’s nothing to compare.</p>
      </Shell>
    );
  }

  // Resolve the text diff server-side against the two captures actually shown (exact timestamps).
  const diff = await fetchDiffText(matchA.original, matchA.timestamp, matchB.timestamp);

  return (
    <Shell initial={url}>
      <div className="wb-diff">
      <DiffHeader url={url} rows={snap.rows} />

      <DiffSelectors url={stripScheme(url)} options={options} aInit={matchA.timestamp} bInit={matchB.timestamp} />

      <div className="wb-diff-legend" aria-hidden>
        <span>
          <span className="wb-diff-key wb-diff-del" /> Yellow indicates content removed
        </span>
        <span>
          <span className="wb-diff-key wb-diff-ins" /> Blue indicates content added
        </span>
      </div>

      <div className="wb-diff-frames">
        <DiffFrame tone="left" match={matchA} url={url} />
        <DiffFrame tone="right" match={matchB} url={url} />
      </div>

      <p className="wb-diff-note">
        The two archived pages above load in isolated frames this site can’t read into, so the exact
        wording that changed is shown as a text comparison below — removed text in yellow, added text
        in blue.
      </p>

      <DiffPanel diff={diff} />
      </div>
    </Shell>
  );
}

function DiffHeader({ url, rows }: { url: string; rows: CdxRow[] }) {
  const valid = rows.filter((r) => /^\d{14}$/.test(r.timestamp)).map((r) => r.timestamp).sort();
  const first = valid[0];
  const last = valid[valid.length - 1];
  return (
    <>
      <div className="breadcrumb">
        Compare captures · <Link href={`/web/changes/${stripScheme(url)}`}>Changes to {url}</Link>
      </div>
      <h2 className="wb-diff-title">{url}</h2>
      {valid.length > 0 && first && last ? (
        <p className="wb-diff-intro">
          Compare any two captures of this URL from our collection of{' '}
          <b>{valid.length.toLocaleString()}</b>, dating from <b>{fmtDay(first)}</b> to{' '}
          <b>{fmtDay(last)}</b>. Times in UTC.
        </p>
      ) : null}
    </>
  );
}

function DiffFrame({ tone, match, url }: { tone: 'left' | 'right'; match: CdxRow; url: string }) {
  return (
    <figure className={`wb-diff-frame-wrap tone-${tone}`}>
      <figcaption className="wb-diff-frame-cap">
        <span className="wb-diff-frame-dot" aria-hidden />
        Captured <b>{formatTs14(match.timestamp)}</b> UTC
      </figcaption>
      <ReplaySandboxFrame
        className="wb-diff-frame"
        src={replayFrameSrc(match.timestamp, match.original)}
        title={`Archived ${match.original} captured ${formatTs14(match.timestamp)} UTC`}
      />
    </figure>
  );
}

function DiffSeg({ seg }: { seg: DiffSegment }) {
  if (!seg.text) return null;
  const cls =
    seg.op === 'delete' ? 'wb-diff-del' : seg.op === 'insert' ? 'wb-diff-ins' : 'wb-diff-eq';
  // React renders this as a text node (escaped) — archived content is never interpreted as HTML.
  return <span className={cls}>{seg.text} </span>;
}

function DiffPanel({ diff }: { diff: DiffTextResult }) {
  if (diff.error) {
    return <p className="notice">The comparison could not be loaded right now. Please try again in a moment.</p>;
  }
  if (diff.notFound) {
    return (
      <p className="notice">
        One of these captures isn’t available in the archive, so no text comparison can be shown.
      </p>
    );
  }
  if (!diff.textDiffAvailable) {
    return (
      <p className="notice">These captures aren’t text, so there’s no text comparison — only the rendered pages above.</p>
    );
  }
  if (diff.tooLarge) {
    return (
      <p className="notice">These captures are too large to compare as text — only the rendered pages above.</p>
    );
  }
  if (!diff.changed) {
    return <p className="notice">No text changes between these captures.</p>;
  }
  return (
    <div className="wb-diff-panel">
      {diff.truncated ? (
        <p className="wb-diff-trunc">
          These pages are long — only the earlier part of each was compared.
        </p>
      ) : null}
      <div className="wb-diff-text">
        {diff.segments.map((seg, i) => (
          <DiffSeg key={i} seg={seg} />
        ))}
      </div>
    </div>
  );
}
