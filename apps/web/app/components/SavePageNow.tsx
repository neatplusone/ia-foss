'use client';
import { LocalTime } from './LocalTime';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { FilePlus2 } from 'lucide-react';

/** Save Page Now — capture a live page with this instance's own fetcher (native capture, D31).
 *  Modelled on web.archive.org's panel: the same options, in the same order and wording. An
 *  option this archive cannot carry out for this person (no screenshot service, mail not set up,
 *  not signed in) is not shown at all; `/api/save/options` says which ones are.
 *
 *  A save runs in the background on the server. The panel asks every couple of seconds how it is
 *  going, so a save with "Save outlinks" shows each linked page as it is done, and it goes on if
 *  this tab is closed. Reloading the page in the same tab picks the save up again. */

interface Choices {
  outlinks: boolean;
  outlinksMax: number;
  screenshot: boolean;
  adBlocker: boolean;
  keep: boolean;
  mail: boolean;
  withAccount?: string[];
}

interface Page {
  url: string;
  state: 'waiting' | 'saved' | 'skipped';
  reason?: string | null;
  timestamp?: string;
  status?: number;
  final_url?: string;
  resources?: number;
  failed?: number;
  bytes?: number;
  notes?: string[];
  title?: string;
  screenshot?: boolean;
}

interface Job {
  id: string;
  url: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'canceled';
  options: Record<string, boolean>;
  pages: Page[];
  counts: { total: number; saved: number; skipped: number; waiting: number };
  error: string | null;
  notes: string[];
  waitingUntil: string | null;
  mail: { state: string; note: string | null } | null;
  wacz: { href: string; until: string } | null;
}

const NO_EXTRAS: Choices = { outlinks: false, outlinksMax: 0, screenshot: false, adBlocker: false, keep: false, mail: false };
const REMEMBER = 'ia-foss.save-now';
const ACTIVE = (j: Job | null) => j !== null && (j.status === 'queued' || j.status === 'running');

function remembered(): { id: string; token?: string } | null {
  try {
    const raw = window.sessionStorage.getItem(REMEMBER);
    const v = raw ? (JSON.parse(raw) as { id?: unknown; token?: unknown }) : null;
    if (v && typeof v.id === 'string') return { id: v.id, ...(typeof v.token === 'string' ? { token: v.token } : {}) };
  } catch {
    /* no storage here: the save still runs, it is only not picked up again after a reload */
  }
  return null;
}

function remember(value: { id: string; token?: string } | null): void {
  try {
    if (value) window.sessionStorage.setItem(REMEMBER, JSON.stringify(value));
    else window.sessionStorage.removeItem(REMEMBER);
  } catch {
    /* see above */
  }
}

const shotHref = (p: Page) => `/api/save/screenshot?url=${encodeURIComponent(p.url)}&ts=${p.timestamp}`;
const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

export function SavePageNow({
  compact = false,
  initialUrl = '',
}: {
  compact?: boolean;
  /** Prefill for `/save/{url}` (the "Save this URL" link on a never-captured page). */
  initialUrl?: string;
}) {
  const [url, setUrl] = useState(initialUrl);
  const [choices, setChoices] = useState<Choices>(NO_EXTRAS);
  const [outlinks, setOutlinks] = useState(false);
  const [saveErrors, setSaveErrors] = useState(true);
  const [screenshot, setScreenshot] = useState(false);
  const [noAdBlocker, setNoAdBlocker] = useState(false);
  const [keep, setKeep] = useState(false);
  const [mail, setMail] = useState(false);
  const [mailWacz, setMailWacz] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const token = useRef<string | undefined>(undefined);

  // Which options this archive offers to this person; and a save this tab was already watching.
  useEffect(() => {
    let gone = false;
    fetch('/api/save/options', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { choices?: Choices } | null) => {
        if (!gone && d?.choices) setChoices(d.choices);
      })
      .catch(() => {});
    const before = remembered();
    if (before) {
      token.current = before.token;
      fetch(`/api/save/${before.id}${before.token ? `?t=${encodeURIComponent(before.token)}` : ''}`, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { job?: Job } | null) => {
          if (gone) return;
          if (d?.job) setJob(d.job);
          else remember(null);
        })
        .catch(() => {});
    }
    return () => {
      gone = true;
    };
  }, []);

  // While a save is running, ask how it is going.
  const jobId = job?.id;
  const running = ACTIVE(job);
  useEffect(() => {
    if (!jobId || !running) return;
    let gone = false;
    const timer = window.setInterval(() => {
      fetch(`/api/save/${jobId}${token.current ? `?t=${encodeURIComponent(token.current)}` : ''}`, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { job?: Job } | null) => {
          if (!gone && d?.job) setJob(d.job);
        })
        .catch(() => {});
    }, 2000);
    return () => {
      gone = true;
      window.clearInterval(timer);
    };
  }, [jobId, running]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    let u = url.trim();
    if (!u || busy || running) return;
    if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
    setBusy(true);
    setError(null);
    setJob(null);
    remember(null);
    try {
      const res = await fetch('/api/save', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: u,
          saveErrors,
          outlinks: choices.outlinks && outlinks,
          screenshot: choices.screenshot && screenshot,
          disableAdBlocker: choices.adBlocker && screenshot && noAdBlocker,
          keep: choices.keep && keep,
          mail: choices.mail && mail,
          mailWacz: choices.mail && mailWacz,
        }),
      });
      const data = (await res.json()) as { ok: boolean; error?: string; job?: Job; token?: string };
      if (!res.ok || !data.ok || !data.job) setError(data.error ?? 'The page could not be saved.');
      else {
        token.current = data.token;
        // A save that is still running is picked up again after a reload; a finished one needs no memory.
        if (ACTIVE(data.job)) remember({ id: data.job.id, ...(data.token ? { token: data.token } : {}) });
        setJob(data.job);
      }
    } catch {
      setError('The page could not be saved.');
    } finally {
      setBusy(false);
    }
  }

  const stop = useCallback(async () => {
    if (!jobId) return;
    try {
      const res = await fetch(`/api/save/${jobId}${token.current ? `?t=${encodeURIComponent(token.current)}` : ''}`, {
        method: 'DELETE',
      });
      const d = (await res.json()) as { job?: Job };
      if (d.job) setJob(d.job);
    } catch {
      /* the next look says what happened */
    }
  }, [jobId]);

  const first = job?.pages[0];
  const linked = job ? job.pages.slice(1) : [];
  const linkedSaved = linked.filter((p) => p.state === 'saved');
  const linkedNot = linked.filter((p) => p.state === 'skipped');

  return (
    <section className={`save-now${compact ? ' compact' : ''}`} aria-label="Save Page Now">
      <h2 className="save-now-title">
        <FilePlus2 size={compact ? 20 : 24} />
        Save Page Now
      </h2>
      <form className="form-card" onSubmit={save}>
        <label>
          Page URL
          <input
            type="text"
            inputMode="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://"
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        <div className="save-opts">
          {choices.outlinks && (
            <label className="checkbox" title={`Also saves the pages this page links to, up to ${choices.outlinksMax}.`}>
              <input type="checkbox" checked={outlinks} onChange={(e) => setOutlinks(e.target.checked)} />
              Save outlinks
            </label>
          )}
          <label className="checkbox">
            <input type="checkbox" checked={saveErrors} onChange={(e) => setSaveErrors(e.target.checked)} />
            Save error pages (HTTP Status=4xx, 5xx)
          </label>
          {choices.screenshot && (
            <label className="checkbox" title="Also keeps a picture of the page as a browser shows it.">
              <input type="checkbox" checked={screenshot} onChange={(e) => setScreenshot(e.target.checked)} />
              Save screenshot
            </label>
          )}
          {choices.adBlocker && (
            <label
              className={`checkbox${screenshot ? '' : ' save-opt-off'}`}
              title="Adverts are left out of the screenshot unless this is ticked. It changes nothing else."
            >
              <input
                type="checkbox"
                checked={screenshot && noAdBlocker}
                disabled={!screenshot}
                onChange={(e) => setNoAdBlocker(e.target.checked)}
              />
              Disable ad blocker
            </label>
          )}
          {choices.keep && (
            <label className="checkbox" title="Adds the page to the list of saved pages on your profile.">
              <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
              Save also in my web archive
            </label>
          )}
          {choices.mail && (
            <label className="checkbox" title="Sent to the email address of your account when the save is finished.">
              <input type="checkbox" checked={mail} onChange={(e) => setMail(e.target.checked)} />
              Email me the results
            </label>
          )}
          {choices.mail && (
            <label
              className="checkbox"
              title="Sent to the email address of your account: the saved pages in one file that web archive viewers can open."
            >
              <input type="checkbox" checked={mailWacz} onChange={(e) => setMailWacz(e.target.checked)} />
              Email me a WACZ file with the results
            </label>
          )}
        </div>
        {choices.withAccount && choices.withAccount.length > 0 && (
          <div className="notice save-signin">
            <Link href="/login?next=%2Fsave">Sign in</Link> to use extra features:
            <ul>
              {choices.withAccount.map((label) => (
                <li key={label}>{label}</li>
              ))}
            </ul>
          </div>
        )}
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={busy || running || !url.trim()}>
            {busy || running ? 'Saving…' : 'Save page'}
          </button>
          {running && (
            <button type="button" className="btn" onClick={stop}>
              Stop
            </button>
          )}
        </div>
      </form>
      <p className="save-caption">
        Capture a web page as it appears now for use as a trusted citation in the future.
      </p>
      {busy && (
        <p className="notice" style={{ marginTop: 12 }} role="status">
          Starting the save.
        </p>
      )}
      {error && (
        <p className="notice notice-error" style={{ marginTop: 12 }} role="alert">
          {error}
        </p>
      )}
      {job && running && (
        <p className="notice" style={{ marginTop: 12 }} role="status">
          {job.counts.total <= 1
            ? 'Fetching the page and the files it uses. This can take up to a minute.'
            : `Saving the pages this page links to: ${job.counts.saved + job.counts.skipped - 1} of ${job.counts.total - 1} done.`}
          {job.waitingUntil ? <> Pausing until <LocalTime at={job.waitingUntil} timeOnly />, so sites are not asked too often.</> : ''}
          {job.counts.total > 1 ? ' You can close this page; the save goes on.' : ''}
        </p>
      )}
      {job && !running && (!first || first.state !== 'saved') && (
        <p className="notice notice-error" style={{ marginTop: 12 }} role="alert">
          {job.error ?? first?.reason ?? (job.status === 'canceled' ? 'The save was stopped.' : 'The page could not be saved.')}
        </p>
      )}
      {job && first && first.state === 'saved' && (
        <div className="save-done" role="status">
          <div className="save-done-head">
            <div className="save-done-what">
              <strong>Saved</strong>
              <span className="save-done-url">{first.url}</span>
            </div>
            <div className="save-done-actions">
              <a className="btn btn-primary" href={`/web/${first.timestamp}/${first.url}`}>
                View the capture
              </a>
              <a className="btn" href={`/web/*/${first.url}`}>
                All captures
              </a>
            </div>
          </div>
          <dl className="save-done-facts">
            <div>
              <dt>The page answered</dt>
              <dd>HTTP {first.status}</dd>
            </div>
            <div>
              <dt>Files saved with it</dt>
              <dd>{(first.resources ?? 0).toLocaleString('en-US')}</dd>
            </div>
            {first.failed ? (
              <div>
                <dt>Could not be fetched</dt>
                <dd>{first.failed.toLocaleString('en-US')}</dd>
              </div>
            ) : null}
            <div>
              <dt>Size</dt>
              <dd>{Math.max(1, Math.round((first.bytes ?? 0) / 1024)).toLocaleString('en-US')} KB</dd>
            </div>
          </dl>
          {first.final_url && first.final_url.replace(/\/$/, '') !== first.url.replace(/\/$/, '') ? (
            <p className="save-done-line">It redirected to {first.final_url}.</p>
          ) : null}
          {(first.notes ?? []).map((n) => (
            <p key={n} className="save-done-line">
              {n}
            </p>
          ))}
          {first.screenshot && (
            <figure className="save-shot">
              <a href={shotHref(first)} target="_blank" rel="noopener">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={shotHref(first)} alt={`Screenshot of ${first.url}`} loading="lazy" />
              </a>
              <figcaption>
                <a href={shotHref(first)} target="_blank" rel="noopener">
                  Screenshot
                </a>
                <span>The page as a browser showed it just after it was saved.</span>
              </figcaption>
            </figure>
          )}
          {job.notes.map((n) => (
            <p key={n} className="save-done-line">
              {n}
            </p>
          ))}
          {linked.length > 0 && (
            <div className="save-links">
              <p className="save-done-line">
                <strong>Pages it links to:</strong> {linkedSaved.length.toLocaleString('en-US')} saved,{' '}
                {linkedNot.length.toLocaleString('en-US')} not saved
                {job.counts.waiting ? `, ${job.counts.waiting.toLocaleString('en-US')} still to do` : ''}.
              </p>
              {linkedSaved.length > 0 && (
                <details>
                  <summary>Saved ({linkedSaved.length.toLocaleString('en-US')})</summary>
                  <ul>
                    {linkedSaved.map((p) => (
                      <li key={p.url}>
                        <a href={`/web/${p.timestamp}/${p.url}`}>{p.title || p.url}</a>
                        {p.title ? <span className="save-links-url"> {p.url}</span> : null}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {linkedNot.length > 0 && (
                <details>
                  <summary>Not saved ({linkedNot.length.toLocaleString('en-US')})</summary>
                  <ul>
                    {linkedNot.map((p) => (
                      <li key={p.url}>
                        {p.url}
                        <span className="save-links-url"> {p.reason ?? 'It could not be saved.'}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
          {!running && job.wacz && (
            <div className="save-done-file">
              <a className="btn" href={job.wacz.href} rel="nofollow">
                Download WACZ
              </a>
              <span className="save-links-url">
                The saved pages in one file, for web archive viewers. Available until <LocalTime at={job.wacz.until} />.
              </span>
            </div>
          )}
          {!running && job.options.keep && (
            <p className="save-done-line">The saved pages were added to the web archive list on your profile.</p>
          )}
          {!running && job.mail && (
            <p className="save-done-line">
              {job.mail.state === 'sent'
                ? 'The results were sent to the email address of your account.'
                : job.mail.state === 'dropped'
                  ? (job.mail.note ?? 'The email could not be sent.')
                  : 'The results are being sent to the email address of your account.'}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
