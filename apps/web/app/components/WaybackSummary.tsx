import type { SummaryStats, Tally, MimeTally } from '../lib/wayback-views';

/** Summary tab (archive.org parity). A host-wide roll-up over our `/cdx` prefix feed: the host
 *  badge, a "Saved N times between X and Y" line, then the MIME-types table archive.org leads with
 *  (Captures · Unique URLs per type), plus status-code and per-year breakdowns. Server-rendered,
 *  no client charts — proportional bars stand in for archive.org's pie/bar graphs. */

/** `YYYYMMDDhhmmss` -> `YYYY-MM-DD` (UTC), date only (house rule). */
function fmtDate(ts?: string): string {
  return ts && ts.length >= 8 ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}` : '—';
}

/** The MIME-types count table — archive.org's centrepiece: one row per type, captures-descending,
 *  with both the capture count and the number of distinct URLs served as that type. A thin inline
 *  bar keeps the proportions readable without a chart library. */
function MimeTable({ rows }: { rows: MimeTally[] }) {
  const max = rows.reduce((m, r) => Math.max(m, r.count), 0) || 1;
  return (
    <table className="wb-sum-table">
      <thead>
        <tr>
          <th>MIME type</th>
          <th className="num">Captures</th>
          <th className="num">Unique URLs</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.label}>
            <th scope="row" className="wb-sum-mime">
              <span className="wb-sum-mime-l" title={r.label}>
                {r.label}
              </span>
              <span className="wb-bar-track" aria-hidden>
                <span className="wb-bar-fill" style={{ width: `${(r.count / max) * 100}%` }} />
              </span>
            </th>
            <td className="num">{r.count.toLocaleString()}</td>
            <td className="num">{r.urls.toLocaleString()}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** A simple proportional-bar facet panel (status codes, per-year), server-rendered. */
function BarList({ title, rows }: { title: string; rows: Tally[] }) {
  const max = rows.reduce((m, r) => Math.max(m, r.count), 0) || 1;
  return (
    <div className="wb-sum-panel">
      <h3 className="wb-sum-title">{title}</h3>
      {rows.length === 0 ? (
        <p className="empty-note">No data.</p>
      ) : (
        <ul className="wb-bars">
          {rows.map((r) => (
            <li key={r.label}>
              <span className="wb-bar-label" title={r.label}>
                {r.label}
              </span>
              <span className="wb-bar-track">
                <span className="wb-bar-fill" style={{ width: `${(r.count / max) * 100}%` }} />
              </span>
              <span className="wb-bar-n">{r.count.toLocaleString()}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function WaybackSummary({ host, stats }: { host: string; stats: SummaryStats }) {
  return (
    <div className="wb-summary">
      <div className="wb-sum-host" title={host}>
        <span className="k">host</span>
        <span className="v">{host}</span>
      </div>

      <p className="wb-sum-saved">
        Saved <b>{stats.captures.toLocaleString()}</b> time{stats.captures === 1 ? '' : 's'}
        {stats.first && stats.last ? (
          <>
            {' '}
            between <b>{fmtDate(stats.first)}</b> and <b>{fmtDate(stats.last)}</b>
          </>
        ) : null}{' '}
        · <b>{stats.urls.toLocaleString()}</b> unique URL{stats.urls === 1 ? '' : 's'} · times in UTC
      </p>

      <h3 className="wb-sum-h">Summary on MIME-types count</h3>
      {stats.byMime.length === 0 ? (
        <p className="notice">No captures found under this host.</p>
      ) : (
        <MimeTable rows={stats.byMime} />
      )}

      <div className="wb-sum-grid2">
        <BarList title="Status codes" rows={stats.byStatus} />
        <BarList title="Captures per year" rows={stats.byYear} />
      </div>
    </div>
  );
}
