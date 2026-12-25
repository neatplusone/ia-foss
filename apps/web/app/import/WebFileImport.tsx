'use client';
/**
 * "From your computer" on the import page's Websites tab: drop or choose .warc, .warc.gz or .wacz
 * files (ArchiveWeb.page, Browsertrix, wget…), streamed one at a time with progress. Where they go is
 * the operator's choice (`lib/web-file-mode.ts`):
 *  - `wayback` (default): straight into the Wayback, no item. The files added so far are listed
 *    below, each with how it is getting on, links to its sites, and Remove.
 *  - `item`: into a new item named after the first file (or one of yours); each row then follows
 *    the file until its pages are in the Wayback.
 */
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { dropSource, readDrop, sizeText } from '../edit/[identifier]/files/add-files';
import { isWebFile, webFileLine } from './web-file';

type Phase = 'waiting' | 'sending' | 'reading' | 'done' | 'failed';

interface Row {
  id: number;
  file: File;
  phase: Phase;
  progress: number;
  text: string;
  sites: { host: string; pages: number }[];
}

/** A file added straight to the Wayback, as the web archive lists it. */
interface Added {
  id: string;
  filename: string | null;
  state: string;
  visibility: string;
  pages: number | null;
  note: string | null;
  created: string;
  sites: { host: string; pages: number }[];
}

const SETTLED = new Set(['published', 'failed', 'withdrawn']);

interface Sent {
  ok: boolean;
  status: number;
  error: string;
  retryAfter?: number;
}

let nextId = 1;

export function WebFileImport({ visibilities, mode }: { visibilities: readonly string[]; mode: 'wayback' | 'item' }) {
  const direct = mode === 'wayback';
  const [rows, setRows] = useState<Row[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [visibility, setVisibility] = useState(visibilities[0] ?? 'public');
  const [into, setInto] = useState('');
  const [item, setItem] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [running, setRunning] = useState(false);
  const [over, setOver] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const inFlight = useRef<XMLHttpRequest | null>(null);
  const stopped = useRef(false);
  const [added, setAdded] = useState<Added[] | null>(null);
  const [listError, setListError] = useState('');
  const [removing, setRemoving] = useState<string | null>(null);

  async function loadAdded() {
    const res = await fetch('/api/import/web-files/direct', { cache: 'no-store' }).catch(() => null);
    const body = res ? ((await res.json().catch(() => null)) as { ok?: boolean; files?: Added[]; error?: string } | null) : null;
    if (body?.ok && Array.isArray(body.files)) {
      setAdded(body.files);
      setListError('');
    } else {
      setListError(body?.error ?? 'Could not reach the server.');
    }
  }

  // The files added so far, asked again every few seconds while one is still being read.
  const unsettled = (added ?? []).some((f) => !SETTLED.has(f.state));
  useEffect(() => {
    if (!direct) return;
    void loadAdded();
  }, [direct]);
  useEffect(() => {
    if (!direct || !unsettled) return;
    const t = setInterval(() => void loadAdded(), 3000);
    return () => clearInterval(t);
  }, [direct, unsettled]);

  // Asked on the row itself ("Remove its pages? Yes / No"), not in a browser dialog.
  const [confirming, setConfirming] = useState<string | null>(null);
  async function remove(f: Added) {
    setConfirming(null);
    setRemoving(f.id);
    const res = await fetch(`/api/import/web-files/direct?id=${encodeURIComponent(f.id)}`, { method: 'DELETE' }).catch(() => null);
    setRemoving(null);
    if (!res?.ok) {
      const body = res ? ((await res.json().catch(() => ({}))) as { error?: string }) : {};
      setListError(body.error ?? 'Could not reach the server.');
    }
    await loadAdded();
  }

  const update = (id: number, patch: Partial<Row>) =>
    setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  // Leaving the page while a file is on its way would break it off.
  useEffect(() => {
    if (!running) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [running]);

  function add(files: File[]) {
    const ok = files.filter((f) => isWebFile(f.name));
    setSkipped(files.filter((f) => !isWebFile(f.name)).map((f) => f.name));
    setError('');
    setRows((rs) => {
      // The same name chosen again replaces the one waiting.
      const kept = rs.filter((r) => r.phase !== 'waiting' || !ok.some((f) => f.name === r.file.name));
      return [
        ...kept,
        ...ok.map((file) => ({ id: nextId++, file, phase: 'waiting' as const, progress: 0, text: sizeText(file.size), sites: [] })),
      ];
    });
  }

  function send(identifier: string, row: Row): Promise<Sent> {
    return new Promise<Sent>((resolve) => {
      const xhr = new XMLHttpRequest();
      inFlight.current = xhr;
      if (direct) {
        const q = new URLSearchParams({ name: row.file.name, visibility });
        xhr.open('PUT', `/api/import/web-files/direct?${q.toString()}`);
      } else {
        const q = new URLSearchParams({ identifier, name: row.file.name });
        xhr.open('PUT', `/api/items/files/upload?${q.toString()}`);
      }
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && e.total > 0) {
          const pct = Math.round((e.loaded / e.total) * 100);
          update(row.id, { progress: pct, text: `Uploading… ${pct}% of ${sizeText(row.file.size)}` });
        }
      };
      xhr.upload.onload = () => update(row.id, { progress: 100, text: 'Storing the file…' });
      xhr.onload = () => {
        let body: { ok?: unknown; error?: unknown; retryAfter?: unknown } = {};
        try {
          body = JSON.parse(xhr.responseText) as typeof body;
        } catch {
          /* answered from the status below */
        }
        resolve({
          ok: xhr.status === 200 && body.ok === true,
          status: xhr.status,
          error: typeof body.error === 'string' && body.error ? body.error : `The upload failed (HTTP ${xhr.status}).`,
          ...(typeof body.retryAfter === 'number' ? { retryAfter: body.retryAfter } : {}),
        });
      };
      xhr.onerror = () => resolve({ ok: false, status: 0, error: 'Could not reach the server. Please try again.' });
      xhr.onabort = () => resolve({ ok: false, status: 0, error: 'Cancelled.' });
      xhr.send(row.file);
    }).finally(() => {
      inFlight.current = null;
    });
  }

  /** Ask how the file is getting on until its pages are in (or it is clear they will not be). */
  async function follow(identifier: string, row: Row) {
    const started = Date.now();
    for (;;) {
      await new Promise((ok) => setTimeout(ok, 3000));
      const q = new URLSearchParams({ identifier, name: row.file.name });
      const res = await fetch(`/api/import/web-files?${q.toString()}`, { cache: 'no-store' }).catch(() => null);
      const body = res?.ok ? ((await res.json().catch(() => null)) as Record<string, unknown> | null) : null;
      if (!body) {
        if (Date.now() - started > 10 * 60_000) {
          return update(row.id, { phase: 'done', text: 'Uploaded. Check the item later to see its pages.' });
        }
        continue;
      }
      const line = webFileLine(
        {
          state: typeof body.state === 'string' ? body.state : null,
          pages: typeof body.pages === 'number' ? body.pages : null,
          note: typeof body.note === 'string' ? body.note : null,
        },
        Date.now() - started,
      );
      const sites = Array.isArray(body.sites) ? (body.sites as Row['sites']) : [];
      update(row.id, { text: line.text, sites, ...(line.done ? { phase: line.failed ? 'failed' : 'done' } : {}) });
      if (line.done) return;
    }
  }

  async function start() {
    const waiting = rows.filter((r) => r.phase === 'waiting' || r.phase === 'failed');
    if (waiting.length === 0) return;
    setRunning(true);
    setError('');
    stopped.current = false;
    try {
      let identifier = item ?? '';
      if (!direct && !identifier) {
        const res = await fetch('/api/import/web-files', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ filenames: waiting.map((r) => r.file.name), visibility, ...(into.trim() ? { item: into.trim() } : {}) }),
        }).catch(() => null);
        const body = res ? ((await res.json().catch(() => ({}))) as { ok?: boolean; identifier?: string; error?: string }) : {};
        if (!res || !body.ok || !body.identifier) {
          setError(body.error ?? 'Could not reach the server. Please try again.');
          return;
        }
        identifier = body.identifier;
        setItem(identifier);
      }
      const followers: Promise<void>[] = [];
      for (const row of waiting) {
        if (stopped.current) break;
        update(row.id, { phase: 'sending', progress: 0, text: 'Starting…', sites: [] });
        let out = await send(identifier, row);
        while (!out.ok && out.status === 429 && !stopped.current) {
          const s = out.retryAfter ?? 30;
          update(row.id, { text: `Too many files in a short time; continuing in ${s} s` });
          await new Promise((ok) => setTimeout(ok, s * 1000));
          out = await send(identifier, row);
        }
        if (out.status === 401) {
          window.location.href = `/login?next=${encodeURIComponent('/import?tab=web&from=file')}`;
          return;
        }
        if (!out.ok) {
          update(row.id, { phase: 'failed', text: out.error });
          continue;
        }
        if (direct) {
          // Now listed below with the files added before; it is followed there.
          setRows((rs) => rs.filter((r) => r.id !== row.id));
          void loadAdded();
          continue;
        }
        update(row.id, { phase: 'reading', text: 'Waiting to be read…' });
        followers.push(follow(identifier, row));
      }
      setRunning(false);
      await Promise.all(followers);
    } finally {
      setRunning(false);
    }
  }

  function cancel() {
    stopped.current = true;
    inFlight.current?.abort();
  }

  const waitingCount = rows.filter((r) => r.phase === 'waiting' || r.phase === 'failed').length;

  return (
    <section className="webfile-import" aria-label="Files from your computer">
      <p style={{ color: 'var(--ia-muted)' }}>
        Add pages you saved yourself with a tool such as ArchiveWeb.page, Browsertrix or wget: a .wacz, .warc or
        .warc.gz file, as it is.{' '}
        {direct
          ? 'Its pages go straight into the Wayback. Removing the file below takes them away again.'
          : 'The files are kept in an item of yours and their pages appear in the Wayback. Deleting a file from the item takes its pages away again.'}
      </p>
      <details className="webfile-tips">
        <summary>Tips for a complete capture</summary>
        <ul>
          <li>
            <strong>Open everything before you stop recording.</strong> Click “load more comments”, “more replies”, tabs
            and galleries, and scroll to the end. What never appeared on screen is not in the file.
          </li>
          <li>
            <strong>Use a real browser.</strong> Many sites refuse plain downloaders such as wget but work in
            ArchiveWeb.page (a Chrome extension) or Browsertrix, which record with a real browser.
          </li>
          <li>
            <strong>Pages behind a sign-in</strong> (for example old.reddit.com, which now shows only to signed-in
            accounts) can be recorded while you are signed in. Before adding such a file:
            <ul>
              <li>
                <strong>Sign out of that site as soon as you finish recording.</strong> The file can contain your
                sign-in, and signing out makes it useless to anyone who gets the file.
              </li>
              <li>Every captured page shows your account: your username, counts and menus.</li>
              <li>An account made only for capturing avoids both.</li>
              <li>
                If you are unsure, choose <em>private</em> below, and make it public once you have looked at the
                pages.
              </li>
            </ul>
          </li>
          <li>
            <strong>Never hand your password to anyone or any tool</strong> to capture for you. Sign in yourself.
          </li>
          <li>
            Only names ending in .wacz, .warc or .warc.gz are taken; unfinished downloads (.part, .partial) are left
            out.
          </li>
        </ul>
      </details>
      <div
        className={`webfile-drop${over ? ' over' : ''}`}
        onDragOver={(e) => {
          if (!Array.from(e.dataTransfer.types).includes('Files')) return;
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          const source = dropSource(e.dataTransfer);
          void readDrop(source).then((chosen) => add(chosen.map((c) => c.file)));
        }}
      >
        <span>Drop .wacz, .warc or .warc.gz files here, or</span>{' '}
        <button type="button" className="btn btn-secondary" onClick={() => picker.current?.click()} disabled={running}>
          Choose files
        </button>
        <input
          ref={picker}
          type="file"
          multiple
          accept=".wacz,.warc,.gz"
          hidden
          onChange={(e) => {
            add(Array.from(e.target.files ?? []));
            e.target.value = '';
          }}
        />
      </div>
      {skipped.length > 0 && (
        <p className="notice">
          Left out (not a .wacz, .warc or .warc.gz file): {skipped.join(', ')}
        </p>
      )}

      {rows.length > 0 && (
        <ul className="webfile-rows">
          {rows.map((r) => (
            <li key={r.id} className={`webfile-row ${r.phase}`}>
              <div className="webfile-name">
                <strong>{r.file.name}</strong>
                {r.phase === 'waiting' && !running && (
                  <button
                    type="button"
                    className="fm-btn"
                    aria-label={`Remove ${r.file.name}`}
                    onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))}
                  >
                    ×
                  </button>
                )}
              </div>
              {r.phase === 'sending' && (
                <div className="upload-progress-bar" aria-hidden="true">
                  <div style={{ width: `${r.progress}%` }} />
                </div>
              )}
              <div className="webfile-text" role={r.phase === 'failed' ? 'alert' : undefined}>
                {r.text}
              </div>
              {r.sites.length > 0 && (
                <div className="webfile-sites">
                  {r.sites.map((s) => (
                    <Link key={s.host} href={`/web/*/${s.host}*`}>
                      {s.host} ({s.pages.toLocaleString('en-US')})
                    </Link>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {rows.length > 0 && direct && visibilities.length > 1 && (
        <div className="form-card form-row">
          <label>
            Who can see the pages
            <select value={visibility} onChange={(e) => setVisibility(e.target.value)} disabled={running}>
              {visibilities.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {rows.length > 0 && !direct && !item && (
        <div className="form-card form-row">
          <label>
            Into an item you already have (optional)
            <input
              type="text"
              value={into}
              onChange={(e) => setInto(e.target.value)}
              placeholder="Leave empty for a new item"
              disabled={running}
            />
          </label>
          {visibilities.length > 1 && !into.trim() && (
            <label>
              Visibility of the new item
              <select value={visibility} onChange={(e) => setVisibility(e.target.value)} disabled={running}>
                {visibilities.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {item && (
        <p>
          The files go into the item <Link href={`/details/${encodeURIComponent(item)}`}>{item}</Link>.
        </p>
      )}
      {rows.length > 0 && (
        <div className="form-actions">
          {running ? (
            <button type="button" className="btn btn-secondary" onClick={cancel}>
              Cancel
            </button>
          ) : (
            waitingCount > 0 && (
              <button type="button" className="btn btn-primary" onClick={() => void start()}>
                Add {waitingCount === 1 ? 'the file' : `${waitingCount} files`} to the Wayback
              </button>
            )
          )}
          {!running && rows.every((r) => r.phase === 'done' || r.phase === 'failed') && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                setRows([]);
                setItem(null);
                setSkipped([]);
              }}
            >
              Clear
            </button>
          )}
        </div>
      )}

      {direct && (
        <section className="webfile-added" aria-labelledby="webfile-added-heading">
          <h3 id="webfile-added-heading">Added to the Wayback</h3>
          {listError && (
            <p className="notice" role="alert">
              {listError}
            </p>
          )}
          {added === null && !listError && <p className="webfile-text">Loading…</p>}
          {added !== null && added.length === 0 && <p className="webfile-text">Nothing added from a file yet.</p>}
          {added !== null && added.length > 0 && (
            <ul className="webfile-rows">
              {added.map((f) => {
                const line = webFileLine({ state: f.state, pages: f.pages, note: f.note }, 0);
                return (
                  <li key={f.id} className={`webfile-row ${line.failed ? 'failed' : line.done ? 'done' : 'reading'}`}>
                    <div className="webfile-name">
                      <strong>{f.filename ?? f.id}</strong>
                      {confirming === f.id ? (
                        <span className="webfile-confirm">
                          {f.pages ? `Remove its ${f.pages.toLocaleString('en-US')} ${f.pages === 1 ? 'page' : 'pages'}?` : 'Remove it?'}{' '}
                          <button type="button" className="fm-btn" onClick={() => void remove(f)}>
                            Remove
                          </button>{' '}
                          <button type="button" className="fm-btn" onClick={() => setConfirming(null)}>
                            Keep
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="fm-btn"
                          disabled={removing === f.id}
                          onClick={() => setConfirming(f.id)}
                          aria-label={`Remove ${f.filename ?? 'this file'} from the Wayback`}
                        >
                          {removing === f.id ? 'Removing…' : 'Remove'}
                        </button>
                      )}
                    </div>
                    <div className="webfile-text">
                      {line.text}
                      {f.visibility !== 'public' && ` (${f.visibility})`} · added {f.created.slice(0, 10)}
                    </div>
                    {f.sites.length > 0 && (
                      <div className="webfile-sites">
                        {f.sites.map((s) => (
                          <Link key={s.host} href={`/web/*/${s.host}*`}>
                            {s.host} ({s.pages.toLocaleString('en-US')})
                          </Link>
                        ))}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
    </section>
  );
}
