'use client';
import { LocalTime } from '../components/LocalTime';
import { ClearEnded } from './ClearEnded';
import { CollectionPicker, settleCollections, type CollectionChoice, type CollectionOption } from './CollectionPicker';
import { shortList } from './short-list';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { itemJobLabel, readItemNote } from './import-outcome';
import { accountHandleFrom, accountJobLabel, looksLikeAccount } from './account-handle';

interface Plan {
  identifier: string;
  title: string;
  mediatype: string;
  files: number;
  originals: number;
  totalBytes: string;
  existing: { ownerId: string | null; darkened: boolean } | null;
}

interface Job {
  id: string;
  identifier: string;
  requestedById: string;
  status: string;
  originalsOnly?: boolean;
  visibility?: string;
  filesTotal: number;
  filesDone: number;
  filesFailed: number;
  bytesTotal: string;
  bytesDone: string;
  /** While it runs: the files downloading now, how much of each is here and how fast. */
  downloading?: { name: string; size: number | null; got: number; bps: number | null }[];
  note: string | null;
  created: string;
}

/** "1.2 GB of 4.0 GB (30%), 2.1 MB/s", or "not moving" when nothing has come for a while. */
function downloadLine(d: { size: number | null; got: number; bps: number | null }): string {
  const of = d.size ? ` of ${human(d.size)} (${Math.min(100, Math.floor((d.got / d.size) * 100))}%)` : '';
  const speed = d.bps == null ? 'starting' : d.bps < 1 ? 'not moving' : `${human(d.bps)}/s`;
  const left = d.size && d.bps && d.bps >= 1 && d.size > d.got ? `, about ${duration((d.size - d.got) / d.bps)} left` : '';
  return `${human(d.got)}${of}, ${speed}${left}`;
}

/** "3 h 20 min", "12 min", "under a minute". */
function duration(seconds: number): string {
  const m = Math.round(seconds / 60);
  if (m < 1) return 'under a minute';
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h >= 48) return `${Math.round(h / 24)} days`;
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

const active = (j: Job) => j.status === 'queued' || j.status === 'running';

/** What importing an account's uploads would bring (nothing is copied to find this out). */
interface AccountPlan {
  handle: string;
  found: number;
  alreadyHere: number;
  toImport: number;
  cannot: number;
  collectionsLeftOut: number;
  totalBytes: number;
  sizeKnownFor: number;
  cutShort: string | null;
}

/** Everything one archive.org account uploaded, being brought in item by item. */
interface AccountImport {
  id: string;
  handle: string;
  requestedById: string;
  status: string;
  found: number;
  alreadyHere: number;
  imported: number;
  missing: number;
  waiting: number;
  cutShort: boolean;
  note: string | null;
  created: string;
  lastChecked: string | null;
  current: Job | null;
}

const accountActive = (a: AccountImport) => a.status === 'queued' || a.status === 'listing' || a.status === 'importing';
const FAILED = 'That could not be done. Please try again.';
const NOT_AN_ACCOUNT = 'That is not an archive.org account. Enter its page link (archive.org/details/@name) or @name.';
const items = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'item' : 'items'}`;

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

/**
 * Import one archive.org item, or everything an archive.org account uploaded: check what it would
 * bring (nothing is copied yet), then start. An account's link (archive.org/details/@name) goes
 * into the same field as an item's. The lists below show your imports — and everyone's, for the
 * people running the archive.
 */
export function ItemImportForm({
  visibilities,
  collections,
  seesEveryone = false,
}: {
  /** Administrators see, and so clear, everyone's imports. */
  seesEveryone?: boolean;
  visibilities: readonly string[];
  /** Only for administrators: the collections an import can be put into. */
  collections?: ReadonlyArray<{ identifier: string; title: string }>;
}) {
  const [choice, setChoice] = useState<CollectionChoice>({ picked: [], fresh: [] });
  // Collections created from this form join the list straight away.
  const [madeHere, setMadeHere] = useState<CollectionOption[]>([]);
  const collectionOptions = [...madeHere, ...(collections ?? [])];

  /** At Start: make the new collections that were named, and return every chosen one. */
  async function chosenCollections(): Promise<string[] | null> {
    if (!collections) return [];
    const done = await settleCollections(choice);
    if (done.made.length) {
      setMadeHere((m) => [...done.made, ...m]);
      setChoice((c) => ({
        picked: [...c.picked, ...done.made.map((x) => x.identifier)],
        fresh: c.fresh.filter((f) => !done.made.some((x) => x.identifier === f.identifier)),
      }));
    }
    if (!done.ok) {
      setError(done.error);
      return null;
    }
    return done.identifiers;
  }
  const [item, setItem] = useState('');
  const [originalsOnly, setOriginalsOnly] = useState(false);
  const [visibility, setVisibility] = useState(visibilities[0] ?? 'public');
  const [allAccounts, setAllAccounts] = useState(false);
  const [allJobs, setAllJobs] = useState(false);
  const [busy, setBusy] = useState<'' | 'check' | 'start' | 'again'>('');
  const [error, setError] = useState('');
  const [plan, setPlan] = useState<Plan | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [me, setMe] = useState('');
  const [accountPlan, setAccountPlan] = useState<AccountPlan | null>(null);
  const [accounts, setAccounts] = useState<AccountImport[]>([]);
  const isAccount = looksLikeAccount(item);

  const loadJobs = useCallback(async () => {
    try {
      const res = await fetch('/api/import/items', { cache: 'no-store' });
      const data = (await res.json()) as { ok: boolean; jobs?: Job[]; me?: string };
      if (data.ok && data.jobs) {
        setJobs(data.jobs);
        setMe(data.me ?? '');
      }
    } catch {
      /* keep the last known list; the next poll retries */
    }
    try {
      const res = await fetch('/api/import/accounts', { cache: 'no-store' });
      const data = (await res.json()) as { ok: boolean; accounts?: AccountImport[]; me?: string };
      if (data.ok && data.accounts) {
        setAccounts(data.accounts);
        setMe(data.me ?? '');
      }
    } catch {
      /* as above */
    }
  }, []);

  const anyActive = jobs.some(active) || accounts.some(accountActive);
  useEffect(() => {
    void loadJobs();
  }, [loadJobs]);
  useEffect(() => {
    if (!anyActive) return;
    const t = setInterval(() => void loadJobs(), 3000);
    return () => clearInterval(t);
  }, [anyActive, loadJobs]);

  /** An account was typed: say what its uploads would bring, and only start once that is shown. */
  async function sendAccount(wanted: 'check' | 'start') {
    const handle = accountHandleFrom(item);
    setError('');
    if (!handle) {
      setError(NOT_AN_ACCOUNT);
      return;
    }
    // Starting is the second step: first the person sees how much there is.
    const action = wanted === 'start' && accountPlan?.handle === handle ? 'start' : 'check';
    setBusy(action);
    if (action === 'check') setAccountPlan(null);
    const into = action === 'start' ? await chosenCollections() : [];
    if (into === null) return setBusy('');
    try {
      const res = await fetch('/api/import/accounts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, account: `@${handle}`, originalsOnly, visibility, ...(into.length ? { collections: into } : {}) }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string } & Partial<AccountPlan>;
      if (!res.ok || !data.ok) {
        setError(data.error ?? FAILED);
      } else if (action === 'check') {
        setAccountPlan(data as AccountPlan);
      } else {
        setAccountPlan(null);
        setItem('');
        await loadJobs();
      }
    } catch {
      setError(FAILED);
    } finally {
      setBusy('');
    }
  }

  /** Look at the account again: only uploads that are not here yet are fetched. */
  async function checkAgain(a: AccountImport) {
    if (busy) return;
    setBusy('again');
    setError('');
    try {
      const res = await fetch(`/api/import/accounts/${a.id}/check`, { method: 'POST' });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) setError(data.error ?? FAILED);
      await loadJobs();
    } catch {
      setError(FAILED);
    } finally {
      setBusy('');
    }
  }

  async function stopAccount(id: string) {
    await fetch(`/api/import/accounts/${id}/cancel`, { method: 'POST' }).catch(() => undefined);
    await loadJobs();
  }

  async function send(action: 'check' | 'start') {
    if (!item.trim() || busy) return;
    if (isAccount) return sendAccount(action);
    setBusy(action);
    setError('');
    if (action === 'check') setPlan(null);
    const into = action === 'start' ? await chosenCollections() : [];
    if (into === null) return setBusy('');
    try {
      const res = await fetch('/api/import/items', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, item, originalsOnly, visibility, ...(into.length ? { collections: into } : {}) }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string } & Partial<Plan>;
      if (!res.ok || !data.ok) {
        setError(data.error ?? 'That could not be done. Please try again.');
      } else if (action === 'check') {
        setPlan(data as Plan);
      } else {
        setPlan(null);
        setItem('');
        await loadJobs();
      }
    } catch {
      setError('That could not be done. Please try again.');
    } finally {
      setBusy('');
    }
  }

  /** Start the same import again: files already here are not downloaded a second time. */
  async function again(j: Job) {
    if (busy) return;
    setBusy('again');
    setError('');
    try {
      const res = await fetch('/api/import/items', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'start',
          item: j.identifier,
          originalsOnly: j.originalsOnly === true,
          ...(j.visibility ? { visibility: j.visibility } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) setError(data.error ?? 'That could not be done. Please try again.');
      await loadJobs();
    } catch {
      setError('That could not be done. Please try again.');
    } finally {
      setBusy('');
    }
  }

  async function stop(id: string) {
    await fetch(`/api/import/items/${id}/cancel`, { method: 'POST' }).catch(() => undefined);
    await loadJobs();
  }

  const shownAccounts = shortList(accounts, (r) => ['queued', 'listing', 'importing'].includes(r.status), allAccounts);
  const shownJobs = shortList(jobs, (r) => r.status === 'queued' || r.status === 'running', allJobs);
  return (
    <>
      <form
        className="form-card"
        onSubmit={(e) => {
          e.preventDefault();
          void send('check');
        }}
      >
        <label>
          Item or account
          <input
            type="text"
            value={item}
            onChange={(e) => {
              setItem(e.target.value);
              setPlan(null);
              setAccountPlan(null);
            }}
            placeholder="archive.org/details/…"
            spellCheck={false}
            autoCapitalize="none"
          />
          <span className="form-hint">
            The item&rsquo;s link on archive.org, or just its name (the last part of the link). To
            import everything an account uploaded, enter the account&rsquo;s page link
            (archive.org/details/@name) or @name.
          </span>
        </label>
        <label className="import-only-originals">
            <input
              type="checkbox"
              checked={originalsOnly}
              onChange={(e) => {
                setOriginalsOnly(e.target.checked);
                setPlan(null);
              }}
            />
            <span>
              <b>Only the original files</b> — leave out the copies archive.org made from them
              (smaller sizes, other formats).
          </span>
        </label>
        <div className="import-choices">
          {collections && <CollectionPicker options={collectionOptions} value={choice} onChange={setChoice} />}
          {visibilities.length > 1 && (
            <label>
              Visibility here
              <select value={visibility} onChange={(e) => setVisibility(e.target.value)}>
                {visibilities.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        <div className="form-actions">
          <button type="submit" className="btn" disabled={busy !== '' || !item.trim()}>
            {busy === 'check' ? 'Asking archive.org…' : 'Check'}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy !== '' || !item.trim()}
            onClick={() => send('start')}
          >
            {busy === 'start'
              ? 'Starting…'
              : isAccount && accountPlan
                ? accountPlan.toImport > 0
                  ? `Import ${items(accountPlan.toImport)}`
                  : 'Start import'
                : 'Start import'}
          </button>
        </div>
      </form>

      {error && <p className="notice notice-error">{error}</p>}

      {plan && (
        <p className="notice">
          <b>{plan.title}</b> ({plan.mediatype}) — {plan.files.toLocaleString('en-US')} file
          {plan.files === 1 ? '' : 's'}, {human(Number(plan.totalBytes))} to copy
          {originalsOnly ? '' : `, of which ${plan.originals.toLocaleString('en-US')} original`}.
          Nothing has been copied yet.{' '}
          {plan.existing ? (
            plan.existing.darkened ? (
              'An item with this name was made unavailable here, so it cannot be imported.'
            ) : (
              <>
                This item is already here: <Link href={`/details/${plan.identifier}`}>{plan.title}</Link>.
                Files that are missing or changed will be added to it.
              </>
            )
          ) : (
            <>
              Once the import has started it will appear here:{' '}
              <Link href={`/details/${plan.identifier}`}>{plan.title}</Link>.
            </>
          )}
        </p>
      )}

      {accountPlan && isAccount && (
        <p className="notice">
          <b>@{accountPlan.handle}</b> has {accountPlan.found.toLocaleString('en-US')} public{' '}
          {accountPlan.found === 1 ? 'upload' : 'uploads'} on archive.org.{' '}
          {accountPlan.toImport > 0 ? (
            <>
              {items(accountPlan.toImport)} would be imported
              {accountPlan.sizeKnownFor > 0 && (
                <>
                  , about {human(accountPlan.totalBytes)} on archive.org
                  {originalsOnly ? ' (less with only the original files)' : ''}
                </>
              )}
              .{' '}
            </>
          ) : (
            'There is nothing new to import. '
          )}
          {accountPlan.alreadyHere > 0 &&
            `${items(accountPlan.alreadyHere)} ${accountPlan.alreadyHere === 1 ? 'is' : 'are'} already here and will not be fetched again. `}
          {accountPlan.cannot > 0 &&
            `${items(accountPlan.cannot)} cannot be imported (the name is taken here by someone else, or was made unavailable). `}
          {accountPlan.collectionsLeftOut > 0 &&
            `${accountPlan.collectionsLeftOut.toLocaleString('en-US')} ${accountPlan.collectionsLeftOut === 1 ? 'collection is' : 'collections are'} left out: only uploads are imported, not favourites or collections. `}
          {accountPlan.cutShort ? `${accountPlan.cutShort} ` : ''}
          Nothing has been copied yet. Items are imported one at a time, each becoming an item of
          yours here; you can look for new uploads again later without anything being copied twice.
        </p>
      )}

      {accounts.length > 0 && (
        <section className="import-jobs" aria-label="Account imports">
          <h2>Accounts</h2>
          <ul>
            {shownAccounts.map((a) => {
              const settled = a.alreadyHere + a.imported + a.missing;
              const pct = a.status === 'importing' && a.found > 0 ? Math.round((settled / a.found) * 100) : null;
              const note = readItemNote(a.note);
              const look = a.status === 'importing' || a.status === 'listing' ? 'running' : a.status;
              return (
                <li key={a.id} className={`import-job is-${look}`}>
                  <div className="import-job-head">
                    <b>@{a.handle}</b>
                    <span className="import-job-status">{accountJobLabel(a)}</span>
                    <span className="import-job-when">
                      {a.lastChecked ? (
                        <>
                          last checked <LocalTime at={a.lastChecked} />
                        </>
                      ) : (
                        <>
                          asked <LocalTime at={a.created} />
                        </>
                      )}
                    </span>
                    {accountActive(a) ? (
                      <button type="button" className="btn btn-small" onClick={() => stopAccount(a.id)}>
                        Stop
                      </button>
                    ) : (
                      <button type="button" className="btn btn-small" disabled={busy !== ''} onClick={() => checkAgain(a)}>
                        Check for new uploads
                      </button>
                    )}
                  </div>
                  {accountActive(a) && (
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
                    {a.status === 'importing' ? (
                      <>
                        {a.found.toLocaleString('en-US')} uploads found: {a.alreadyHere.toLocaleString('en-US')} already
                        here, {a.imported.toLocaleString('en-US')} imported, {a.missing.toLocaleString('en-US')} could not
                        be fetched, {a.waiting.toLocaleString('en-US')} still to go.
                        {a.current && (
                          <>
                            {' '}
                            Now copying <Link href={`/details/${a.current.identifier}`}>{a.current.identifier}</Link>
                            {a.current.filesTotal > 0
                              ? ` (${a.current.filesDone.toLocaleString('en-US')} of ${a.current.filesTotal.toLocaleString('en-US')} files, ${human(Number(a.current.bytesDone))} of ${human(Number(a.current.bytesTotal))})`
                              : ''}
                            .
                          </>
                        )}
                        {a.current?.note ? ` ${readItemNote(a.current.note).summary}` : ''}
                      </>
                    ) : a.status === 'queued' ? (
                      'Waiting for its turn.'
                    ) : (
                      note.summary || (a.status === 'listing' ? 'Nothing is copied until the list of uploads has arrived.' : '')
                    )}
                    {me && a.requestedById !== me ? ' · started by someone else' : ''}
                  </div>
                  {(note.missing.length > 0 || note.more) && !accountActive(a) && (
                    <details className="import-job-note">
                      <summary style={{ cursor: 'pointer' }}>Which items are missing</summary>
                      <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                        {note.missing.map((m) => (
                          <li key={m.name} style={{ overflowWrap: 'anywhere' }}>
                            <b>{m.name}</b>: {m.why}
                          </li>
                        ))}
                        {note.more && <li>{note.more}</li>}
                      </ul>
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
          <p className="import-list-actions">
            {accounts.length > shownAccounts.length || allAccounts ? (
              <button type="button" className="acct-link" onClick={() => setAllAccounts(!allAccounts)}>
                {allAccounts ? 'Show fewer' : `Show all ${accounts.length}`}
              </button>
            ) : null}
            <ClearEnded
              endpoint="/api/import/accounts/clear"
              ended={accounts.filter((r) => !(['queued', 'listing', 'importing'].includes(r.status))).length}
              everyone={seesEveryone}
              onCleared={loadJobs}
            />
          </p>
        </section>
      )}

      {jobs.length > 0 && (
        <section className="import-jobs" aria-label="Item imports">
          <h2>Item imports</h2>
          <ul>
            {shownJobs.map((j) => {
              const pct = j.filesTotal > 0 ? Math.round(((j.filesDone + j.filesFailed) / j.filesTotal) * 100) : null;
              const note = readItemNote(j.note);
              const incomplete = j.status === 'incomplete';
              // the newest import of an item is the one worth starting again
              const latest = jobs.find((o) => o.identifier === j.identifier) === j;
              return (
                <li key={j.id} className={`import-job is-${j.status}`}>
                  <div className="import-job-head">
                    <b>{j.identifier}</b>
                    <span className="import-job-status">{itemJobLabel(j)}</span>
                    <span className="import-job-when">
                      <LocalTime at={j.created} />
                    </span>
                    {active(j) ? (
                      <button type="button" className="btn btn-small" onClick={() => stop(j.id)}>
                        Stop
                      </button>
                    ) : (
                      <>
                        {latest && (incomplete || j.status === 'failed') && (
                          <button
                            type="button"
                            className="btn btn-small"
                            disabled={busy !== ''}
                            onClick={() => again(j)}
                          >
                            {incomplete ? 'Fetch the missing ones' : 'Try again'}
                          </button>
                        )}
                        {j.filesDone > 0 && <Link href={`/details/${j.identifier}`}>Open</Link>}
                      </>
                    )}
                  </div>
                  {active(j) && (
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
                    {j.filesTotal > 0
                      ? `${j.filesDone.toLocaleString('en-US')} of ${j.filesTotal.toLocaleString('en-US')} files, ${human(Number(j.bytesDone))} copied`
                      : j.status === 'queued'
                        ? 'Waiting for its turn: items are imported one at a time.'
                        : ''}
                    {j.filesFailed > 0 && !incomplete ? ` · ${j.filesFailed.toLocaleString('en-US')} not copied` : ''}
                    {note.summary ? ` · ${note.summary}` : ''}
                    {me && j.requestedById !== me ? ' · started by someone else' : ''}
                  </div>
                  {active(j) && (j.downloading?.length ?? 0) > 0 && (
                    <ul className="import-job-note import-downloading" aria-label="Downloading now">
                      {j.downloading!.map((d) => (
                        <li key={d.name}>
                          <span className="import-downloading-name">{d.name}</span>: {downloadLine(d)}
                        </li>
                      ))}
                    </ul>
                  )}
                  {(note.missing.length > 0 || note.more) && (
                    <details className="import-job-note">
                      <summary style={{ cursor: 'pointer' }}>Which files are missing</summary>
                      <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                        {note.missing.map((m) => (
                          <li key={m.name} style={{ overflowWrap: 'anywhere' }}>
                            <b>{m.name}</b>: {m.why}
                          </li>
                        ))}
                        {note.more && <li>{note.more}</li>}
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
              endpoint="/api/import/items/clear"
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
