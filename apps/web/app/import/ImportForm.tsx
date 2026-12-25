'use client';
import { ClearEnded } from './ClearEnded';
import { shortList } from './short-list';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Clock, HardDrive, Layers } from 'lucide-react';
import {
  isActive,
  jobPercent,
  jobSummary,
  toCdxDate,
  type ImportEstimate,
  type ImportJob,
  rateLimitLeft,
} from '../lib/import-estimate';
import { LocalTime } from '../components/LocalTime';
import { captureWhen, carriedOn, dashedDate, importRange, nothingMoreToFetch, siteJobLabel, type MissingCapture } from './import-outcome';

/** A job as listed, with what the engine says about captures it could not fetch. */
type Job = ImportJob & {
  incomplete?: boolean;
  /** Started past the archive's per-import capture limit on purpose. */
  anyway?: boolean;
  missing?: MissingCapture[];
  /** RFC 3339: when the import last went on by itself after a restart of the archive. */
  stats: ImportJob['stats'] & { rate_limited?: boolean; resumed?: string | null; over_limit?: boolean };
};

function human(bytes: number): string {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}

function duration(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  if (seconds < 172800) return `${(seconds / 3600).toFixed(1)} h`;
  return `${(seconds / 86400).toFixed(1)} d`;
}

const year = (ts: string | null) => (ts ? ts.slice(0, 4) : '');

export function ImportForm({ seesEveryone = false }: { seesEveryone?: boolean }) {
  const [site, setSite] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [allJobs, setAllJobs] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [est, setEst] = useState<ImportEstimate | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [starting, setStarting] = useState(false);

  const loadJobs = useCallback(async () => {
    try {
      const res = await fetch('/api/import/jobs', { cache: 'no-store' });
      const data = (await res.json()) as { ok: boolean; jobs?: Job[] };
      if (data.ok && data.jobs) setJobs(data.jobs);
    } catch {
      /* keep the last known list; the next poll retries */
    }
  }, []);

  // Load once, then poll while anything is waiting or running.
  const anyActive = jobs.some(isActive);
  useEffect(() => {
    void loadJobs();
  }, [loadJobs]);
  useEffect(() => {
    if (!anyActive) return;
    const t = setInterval(() => void loadJobs(), 3000);
    return () => clearInterval(t);
  }, [anyActive, loadJobs]);

  /** Start an import: of what the form holds, or the same again as an earlier one. Captures
   *  this archive already holds are not downloaded a second time. `anyway`: go past the
   *  archive's per-import capture limit (offered only once an import stopped at it). */
  async function start(again?: Job, anyway = false) {
    const what = again
      ? {
          site: again.site,
          from: dashedDate(again.from),
          to: dashedDate(again.to),
          anyway: anyway || again.anyway === true,
        }
      : { site, from, to };
    if (!what.site.trim() || starting) return;
    setStarting(true);
    setError(null);
    try {
      const res = await fetch('/api/import/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(what),
      });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!data.ok) setError(data.error ?? 'Could not start the import.');
      else setEst(null);
      await loadJobs();
    } catch {
      setError('Could not start the import.');
    } finally {
      setStarting(false);
    }
  }

  async function cancel(id: string) {
    await fetch(`/api/import/jobs/${id}/cancel`, { method: 'POST' }).catch(() => undefined);
    await loadJobs();
  }

  async function estimate(e: React.FormEvent) {
    e.preventDefault();
    if (!site.trim() || busy) return;
    setBusy(true);
    setError(null);
    setEst(null);
    try {
      const res = await fetch('/api/import/estimate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ site, from, to }),
      });
      const data = (await res.json()) as { ok: boolean; error?: string; estimate?: ImportEstimate };
      if (!data.ok || !data.estimate) setError(data.error ?? 'Estimate failed.');
      else setEst(data.estimate);
    } catch {
      setError('Estimate failed.');
    } finally {
      setBusy(false);
    }
  }

  const shownJobs = shortList(jobs, (r) => r.status === 'queued' || r.status === 'running', allJobs);
  return (
    <>
      <form className="form-card" onSubmit={estimate}>
        <label>
          Site or address
          <input
            type="text"
            value={site}
            onChange={(e) => setSite(e.target.value)}
            placeholder="example.com"
          />
          <span className="form-hint">
            <code>example.com</code> for the whole site, <code>example.com/page.html</code> for one
            address, <code>example.com/dir/*</code> for everything under a path.
          </span>
        </label>
        <div className="form-row">
          <label>
            From
            <input
              type="text"
              inputMode="numeric"
              pattern="\d{4}-\d{2}-\d{2}"
              placeholder="YYYY-MM-DD"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </label>
          <label>
            To
            <input
              type="text"
              inputMode="numeric"
              pattern="\d{4}-\d{2}-\d{2}"
              placeholder="YYYY-MM-DD"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </label>
        </div>
        <div className="form-actions">
          <button type="submit" className="btn" disabled={busy || !site.trim()}>
            {busy ? 'Asking web.archive.org…' : 'Estimate'}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={starting || !site.trim()}
            onClick={() => start()}
          >
            {starting ? 'Starting…' : 'Start import'}
          </button>
        </div>
      </form>

      {error && <p className="notice notice-error">{error}</p>}

      {est && est.captures === 0 && (
        <p className="notice">web.archive.org has no captures of {est.site} in that range.</p>
      )}

      {est && est.captures > 0 && (
        <div className="estimate">
          <div className="estimate-grid">
            <div className="est">
              <Layers size={18} />
              <b>{est.captures.toLocaleString('en-US')}</b>
              <span>captures</span>
            </div>
            <div className="est">
              <HardDrive size={18} />
              <b>{human(est.bytes)}</b>
              <span>to download</span>
            </div>
            <div className="est">
              <Clock size={18} />
              <b>{duration(est.seconds)}</b>
              <span>est. time</span>
            </div>
          </div>
          <p className="notice" style={{ marginTop: 14 }}>
            Counted live from web.archive.org: {est.captures.toLocaleString('en-US')} captures of{' '}
            {est.urls.toLocaleString('en-US')} addresses on {est.site}, {year(est.first)}–
            {year(est.last)}. {est.to_fetch.toLocaleString('en-US')} distinct versions would be
            downloaded, one request at a time. The size is the compressed size web.archive.org
            reports; nothing has been downloaded yet.
          </p>
        </div>
      )}

      {jobs.length > 0 && (
        <section className="import-jobs" aria-label="Imports">
          <h2>Imports</h2>
          <ul>
            {shownJobs.map((j) => {
              const pct = jobPercent(j);
              const failed = j.stats.failed ?? 0;
              const incomplete = j.status === 'done' && (j.incomplete === true || failed > 0);
              const missing = j.missing ?? [];
              // nothing a second try could bring: no button for it
              const settled = nothingMoreToFetch(j);
              // the newest import of a site is the one worth starting again
              const latest = jobs.find((o) => o.site === j.site) === j;
              const fetchedSome = j.status === 'done' && (j.stats.indexed ?? 0) + (j.stats.already ?? 0) > 0;
              // cut off by a restart of the archive, and gone on by itself with what it had
              const resumed = carriedOn(j.stats.resumed);
              // stopped only because it has more captures than one import may have
              const overLimit = j.status === 'failed' && j.stats.over_limit === true;
              return (
                <li key={j.id} className={`import-job is-${j.status}`}>
                  <div className="import-job-head">
                    <b>{j.site}</b>
                    {importRange(j.from, j.to) && (
                      <span className="import-job-range">{importRange(j.from, j.to)}</span>
                    )}
                    <span className="import-job-status">{siteJobLabel(j)}</span>
                    <span className="import-job-when">
                      <LocalTime at={j.created} />
                    </span>
                    {isActive(j) ? (
                      <button type="button" className="btn btn-small" onClick={() => cancel(j.id)}>
                        Cancel
                      </button>
                    ) : (
                      <>
                        {latest && !settled && !overLimit && (incomplete || j.status === 'failed') && (
                          <button
                            type="button"
                            className="btn btn-small"
                            disabled={starting}
                            onClick={() => start(j)}
                          >
                            {incomplete ? 'Fetch the missing ones' : 'Try again'}
                          </button>
                        )}
                        {latest && overLimit && (
                          <button
                            type="button"
                            className="btn btn-small"
                            disabled={starting}
                            title="Import every capture, past this archive's usual limit per import"
                            onClick={() => start(j, true)}
                          >
                            {j.stats.captures
                              ? `Import all ${j.stats.captures.toLocaleString('en-US')} anyway`
                              : 'Import anyway'}
                          </button>
                        )}
                        {fetchedSome && <Link href={`/web/*/${j.site}*`}>Browse</Link>}
                      </>
                    )}
                  </div>
                  {isActive(j) && (
                    <div
                      className={`import-job-bar${pct === null ? ' is-unknown' : ''}`}
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={pct ?? undefined}
                    >
                      <span style={{ width: `${pct ?? 100}%` }} />
                    </div>
                  )}
                  <div className="import-job-note">
                    {j.status === 'queued' && resumed ? 'About to carry on' : jobSummary(j, Date.now(), { wait: false })}
                    {j.status === 'running' && rateLimitLeft(j.stats.waiting_until) ? (
                      <>
                        {' '}
                        — web.archive.org is rate-limiting this archive; carrying on at{' '}
                        <LocalTime at={j.stats.waiting_until} seconds timeOnly /> ({rateLimitLeft(j.stats.waiting_until)})
                      </>
                    ) : null}
                    {isActive(j) && resumed ? (
                      <>
                        {' '}
                        · Carried on after a restart at <LocalTime at={j.stats.resumed} timeOnly />.
                      </>
                    ) : null}
                    {settled
                      ? ' · web.archive.org lists these captures but does not serve them, so there is nothing more to fetch.'
                      : incomplete
                      ? j.stats.rate_limited
                        ? ' · web.archive.org kept asking to slow down, so the import stopped asking. Fetching the missing ones later downloads only those.'
                        : ' · Fetching the missing ones downloads only those.'
                      : ''}
                  </div>
                  {missing.length > 0 && (
                    <details className="import-job-note">
                      <summary style={{ cursor: 'pointer' }}>Which captures are missing</summary>
                      <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                        {missing.map((m) => (
                          <li key={`${m.timestamp} ${m.url}`} style={{ overflowWrap: 'anywhere' }}>
                            <b>{m.url}</b>, saved {captureWhen(m.timestamp)}: {m.why}
                          </li>
                        ))}
                        {failed > missing.length && (
                          <li>and {(failed - missing.length).toLocaleString('en-US')} more</li>
                        )}
                      </ul>
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
          <p className="import-list-actions">
            {jobs.length > shownJobs.length || allJobs ? (
              <button type="button" className="acct-link" onClick={() => setAllJobs(!allJobs)}>
                {allJobs ? 'Show fewer' : `Show all ${jobs.length}`}
              </button>
            ) : null}
            <ClearEnded
              endpoint="/api/import/jobs/clear"
              ended={jobs.filter((r) => !(r.status === 'queued' || r.status === 'running')).length}
              everyone={seesEveryone}
              onCleared={loadJobs}
            />
          </p>
        </section>
      )}
    </>
  );
}
