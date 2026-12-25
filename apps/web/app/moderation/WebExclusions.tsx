'use client';
import { LocalTime } from '../components/LocalTime';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

export interface WebExclusion {
  id: string;
  scope: string;
  /** hide = not shown and not saved; block = not saved, still shown; allow = on the allow list. */
  effect?: string;
  address: string;
  reason: string;
  /** What visitors are told ('' = only that it is excluded). */
  public_note?: string;
  lift_reason?: string;
  by: string;
  created: string | null;
  lifted: string | null;
  lifted_by: string;
}

const SCOPES = [
  { key: 'page', label: 'One page', hint: 'Only this exact address.' },
  {
    key: 'folder',
    label: 'Part of a site',
    hint: 'Every address that starts with this one, e.g. example.com/orders/ — the rest of the site is untouched.',
  },
  { key: 'site', label: 'A whole site', hint: 'Every page on this host.' },
  { key: 'domain', label: 'A site and its subdomains', hint: 'This host and every name under it.' },
] as const;

const EFFECTS = [
  {
    key: 'hide',
    label: 'Hide and stop saving',
    hint: 'Saved copies are no longer shown, and nothing new is saved.',
  },
  {
    key: 'block',
    label: 'Stop saving only',
    hint: 'Nothing new is saved; what is already saved stays visible.',
  },
  {
    key: 'allow',
    label: 'Put on the allow list',
    hint: 'As soon as this list has one entry, ONLY listed addresses can be saved or imported. Nothing is hidden.',
  },
] as const;
const effectLabel = (key?: string) => EFFECTS.find((s) => s.key === (key || 'hide'))?.label ?? key;

interface SiteRow {
  site: string;
  captures: number;
  addresses: number;
  first: string;
  last: string;
  hidden: boolean;
  saving_stopped: boolean;
  on_allow_list: boolean;
}
const day = (ts: string) => (ts.length >= 8 ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}` : '');

/** The sites this archive holds captures of (hidden ones too), with a way to start a rule. */
function ArchivedSites({ onPick }: { onPick: (site: string) => void }) {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<SiteRow[] | null>(null);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function load(nextOffset: number) {
    setBusy(true);
    setFailed(false);
    try {
      const res = await fetch(
        `/api/web-exclusions?sites=1&offset=${nextOffset}&q=${encodeURIComponent(q.trim())}`,
        { cache: 'no-store' },
      );
      const data = (await res.json()) as { sites?: SiteRow[]; total?: number };
      if (!res.ok) throw new Error('failed');
      setRows(data.sites ?? []);
      setTotal(data.total ?? 0);
      setOffset(nextOffset);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="webx-sites" onToggle={(e) => e.currentTarget.open && rows === null && load(0)}>
      <summary>Sites in the web archive</summary>
      <form
        className="webx-sites-search"
        onSubmit={(e) => {
          e.preventDefault();
          void load(0);
        }}
      >
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Part of a site name"
          aria-label="Find a site"
        />
        <button type="submit" className="btn" disabled={busy}>
          {busy ? 'Looking…' : 'Find'}
        </button>
      </form>
      {failed && <p className="flag-error">The list could not be loaded. Please try again.</p>}
      {rows && rows.length === 0 && !failed && <p className="notice">No sites found.</p>}
      {rows && rows.length > 0 && (
        <>
          <div className="saves-scroll">
            <table className="meta-table saves-table">
              <thead>
                <tr>
                  <th scope="col">Site</th>
                  <th scope="col">Saved copies</th>
                  <th scope="col">Addresses</th>
                  <th scope="col">From – to</th>
                  <th scope="col">State</th>
                  <th scope="col" />
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.site}>
                    <td className="saves-url">
                      <a href={`/web/*/${r.site}/*`}>{r.site}</a>
                    </td>
                    <td>{r.captures.toLocaleString('en-US')}</td>
                    <td>{r.addresses.toLocaleString('en-US')}</td>
                    <td className="saves-when">
                      {day(r.first)} – {day(r.last)}
                    </td>
                    <td>
                      {r.hidden
                        ? 'Hidden'
                        : r.saving_stopped
                          ? 'Shown, not saved any more'
                          : r.on_allow_list
                            ? 'On the allow list'
                            : 'Shown'}
                    </td>
                    <td>
                      <button type="button" className="btn" onClick={() => onPick(r.site)}>
                        Make a rule
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="webx-meta">
            {offset + 1}–{offset + rows.length} of {total.toLocaleString('en-US')}, largest first.{' '}
            {offset > 0 && (
              <button type="button" className="btn" disabled={busy} onClick={() => load(Math.max(0, offset - 50))}>
                Previous
              </button>
            )}{' '}
            {offset + rows.length < total && (
              <button type="button" className="btn" disabled={busy} onClick={() => load(offset + 50)}>
                Next
              </button>
            )}
          </p>
        </>
      )}
    </details>
  );
}

const scopeLabel = (key: string) => SCOPES.find((s) => s.key === key)?.label ?? key;

/**
 * Web-archive exclusions (client island on the moderation page). Staff record a request to stop
 * showing an address; its saved pages are hidden everywhere and no new copies are saved, but
 * nothing is deleted, and lifting the exclusion brings them back. Every entry keeps who and why.
 */
export function WebExclusions({ initial }: { initial: WebExclusion[] }) {
  const router = useRouter();
  const [scope, setScope] = useState<string>('page');
  const [effect, setEffect] = useState<string>('hide');
  const [address, setAddress] = useState('');
  const [reason, setReason] = useState('');
  const [publicNote, setPublicNote] = useState('');
  const [lifting, setLifting] = useState('');
  const [liftWhy, setLiftWhy] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  // A removal request (on its own tab) can be copied into this form: "Use for a rule" leaves the
  // details in this browser tab's storage and opens this tab.
  useEffect(() => {
    let d: { address?: unknown; scope?: unknown; reason?: unknown } = {};
    try {
      const raw = window.sessionStorage.getItem('webx-prefill');
      if (!raw) return;
      window.sessionStorage.removeItem('webx-prefill');
      d = JSON.parse(raw) as typeof d;
    } catch {
      return;
    }
    if (typeof d.address === 'string') setAddress(d.address.slice(0, 2000));
    if (d.scope === 'site' || d.scope === 'page') setScope(d.scope);
    if (typeof d.reason === 'string') setReason(d.reason.slice(0, 2000));
    setEffect('hide');
    document.querySelector('.webx-form')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, []);

  async function send(payload: Record<string, string>, tag: string): Promise<boolean> {
    setBusy(tag);
    setError('');
    try {
      const res = await fetch('/api/web-exclusions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(data.error || 'That could not be done. Please try again.');
        return false;
      }
      router.refresh();
      return true;
    } catch {
      setError('That could not be done. Please try again.');
      return false;
    } finally {
      setBusy('');
    }
  }

  const active = initial.filter((e) => !e.lifted);
  const lifted = initial.filter((e) => e.lifted);

  return (
    <section className="upload-card" style={{ marginTop: 18 }}>
      <h2>Web archive rules ({active.length})</h2>
      <p>
        Decide what this archive shows and saves, for one page, part of a site, a site, or a
        whole domain. Use <b>Hide and stop saving</b> when someone asks for saved pages to stop
        being shown (for example, pages that expose people&rsquo;s personal details): they
        disappear from browsing, search and replay. <b>Stop saving only</b> keeps what is there
        and saves nothing new. The <b>allow list</b> limits saving to the sites you name. Nothing
        is ever deleted: lifting a rule undoes it, and the record of it is kept either way.
      </p>
      <ArchivedSites
        onPick={(site) => {
          setAddress(site);
          setScope('site');
          document.querySelector('.webx-form')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }}
      />
      <form
        className="webx-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await send({ scope, effect, address, reason, publicNote: effect === 'hide' ? publicNote : '' }, 'add')) {
            setAddress('');
            setReason('');
            setPublicNote('');
          }
        }}
      >
        <label>
          Web address
          <input
            type="text"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="example.com/page"
            required
            maxLength={2000}
            spellCheck={false}
            autoCapitalize="none"
          />
        </label>
        <fieldset>
          <legend>What to hide</legend>
          {SCOPES.map((s) => (
            <label key={s.key} className="webx-scope">
              <input
                type="radio"
                name="webx-scope"
                checked={scope === s.key}
                onChange={() => setScope(s.key)}
              />
              <span>
                <b>{s.label}</b> — {s.hint}
              </span>
            </label>
          ))}
        </fieldset>
        <fieldset>
          <legend>What the rule does</legend>
          {EFFECTS.map((s) => (
            <label key={s.key} className="webx-scope">
              <input
                type="radio"
                name="webx-effect"
                checked={effect === s.key}
                onChange={() => setEffect(s.key)}
              />
              <span>
                <b>{s.label}</b> — {s.hint}
              </span>
            </label>
          ))}
        </fieldset>
        <label>
          Reason (who asked, when, and why) — kept for staff, never shown to visitors
          <textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            required
            maxLength={2000}
            rows={2}
          />
        </label>
{effect === 'hide' && (
        <label>
          What visitors are told (optional, one sentence, no names or contact details)
          <input
            type="text"
            value={publicNote}
            onChange={(e) => setPublicNote(e.target.value)}
            maxLength={300}
            placeholder="e.g. Removed at the request of the site's owner."
          />
        </label>
        )}
        {error && (
          <p className="flag-error" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={busy !== ''}>
            {busy === 'add' ? 'Saving…' : 'Add rule'}
          </button>
        </div>
      </form>

      {active.length > 0 && (
        <ul className="webx-list">
          {active.map((e) => (
            <li key={e.id}>
              <div>
                <b className="webx-address">{e.address}</b> <span className="webx-tag">{scopeLabel(e.scope)}</span>{' '}
                <span className="webx-tag">{effectLabel(e.effect)}</span>
                <div className="webx-reason">{e.reason}</div>
                <div className="webx-meta">
                  Added <LocalTime at={e.created} />
                  {e.by ? ` by ${e.by}` : ''}
                  {(e.effect || 'hide') !== 'hide'
                    ? ''
                    : e.public_note
                      ? ` · visitors are told: “${e.public_note}”`
                      : ' · visitors are told nothing more'}
                </div>
                {lifting === e.id && (
                  <label className="webx-liftwhy">
                    Why is this being lifted?
                    <input
                      type="text"
                      value={liftWhy}
                      maxLength={2000}
                      onChange={(ev) => setLiftWhy(ev.target.value)}
                    />
                  </label>
                )}
              </div>
              <button
                type="button"
                className="btn"
                disabled={busy !== '' || (lifting === e.id && !liftWhy.trim())}
                onClick={async () => {
                  if (lifting !== e.id) {
                    setLifting(e.id);
                    setLiftWhy('');
                    return;
                  }
                  if (await send({ lift: e.id, reason: liftWhy }, e.id)) setLifting('');
                }}
              >
                {busy === e.id ? 'Lifting…' : lifting === e.id ? 'Confirm lift' : 'Lift'}
              </button>
            </li>
          ))}
        </ul>
      )}

      {lifted.length > 0 && (
        <details className="webx-lifted">
          <summary>Lifted rules ({lifted.length})</summary>
          <ul className="webx-list">
            {lifted.map((e) => (
              <li key={e.id}>
                <div>
                  <b className="webx-address">{e.address}</b>{' '}
                  <span className="webx-tag">{scopeLabel(e.scope)}</span>
                  <div className="webx-reason">{e.reason}</div>
                  <div className="webx-meta">
                    Excluded <LocalTime at={e.created} />
                    {e.by ? ` by ${e.by}` : ''} · lifted <LocalTime at={e.lifted} />
                    {e.lifted_by ? ` by ${e.lifted_by}` : ''}
                    {e.lift_reason ? ` — ${e.lift_reason}` : ''}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
