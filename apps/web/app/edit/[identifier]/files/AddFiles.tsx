'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { CircleX, RotateCcw, Upload } from 'lucide-react';
import {
  addedName,
  addVerdict,
  dropSource,
  enqueue,
  filesFromInput,
  readDrop,
  sizeText,
  type AddVerdict,
  type Chosen,
  type ListedFile,
  type Pending,
} from './add-files';

type Outcome =
  | { ok: true }
  | { ok: false; status: number; error: string; retryAfter?: number; cancelled?: boolean };

/**
 * Adding files from the computer to the item, inside its file editor (as archive.org's file editor
 * does), never through the page that makes a new item. Chosen or dropped files wait in a list that
 * says what each will do (a new file, or which file it replaces); nothing is sent until "Upload".
 * Then they go one at a time, each straight into the item, with its own progress; a failed one can
 * be tried again, and leaving the page while files are on their way asks first.
 */
export function useAddFiles({
  identifier,
  files,
  extraFolders,
  loginAgain,
  paused = false,
}: {
  identifier: string;
  files: readonly ListedFile[];
  /** Folders made on the page that have no file yet. */
  extraFolders: readonly string[];
  loginAgain: () => void;
  /** The file list has unsaved changes: nothing is sent until they are saved or discarded. */
  paused?: boolean;
}) {
  const router = useRouter();
  const [queue, setQueue] = useState<Pending[]>([]);
  const [running, setRunning] = useState(false);
  const [reading, setReading] = useState(false);
  const [summary, setSummary] = useState('');
  // The list as the sending loop sees it, kept in step with what is drawn.
  const queueRef = useRef<Pending[]>([]);
  const filesRef = useRef(files);
  const extraRef = useRef(extraFolders);
  useEffect(() => {
    filesRef.current = files;
    extraRef.current = extraFolders;
  }, [files, extraFolders]);
  const runningRef = useRef(false);
  /** Going to sign in again: not a reason to ask before the page is left. */
  const leaving = useRef(false);
  const stop = useRef(false);
  const inFlight = useRef<XMLHttpRequest | null>(null);
  const stopWaiting = useRef<(() => void) | null>(null);
  const nextId = useRef(1);
  const target = useRef('');
  const picker = useRef<HTMLInputElement>(null);
  const folderPicker = useRef<HTMLInputElement>(null);

  const change = (fn: (q: Pending[]) => Pending[]) => {
    queueRef.current = fn(queueRef.current);
    setQueue(queueRef.current);
  };
  const update = (id: number, patch: Partial<Pending>) =>
    change((q) => q.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  /** What a waiting file will do, against the item as drawn now. */
  const verdictOf = (p: Pending): AddVerdict => addVerdict(p.name, files, extraFolders);

  useEffect(() => {
    // The folder chooser: not in React's list of input attributes.
    folderPicker.current?.setAttribute('webkitdirectory', '');
  }, []);
  // Files on their way, or chosen and not sent yet: leaving the page asks first. A page load asks
  // through the browser; a link inside the site (which does not unload the page) asks here.
  const waiting = queue.some((p) => p.status === 'waiting' && addVerdict(p.name, files, extraFolders).kind !== 'refused');
  const unsaved = running || waiting;
  useEffect(() => {
    if (!unsaved) return;
    const warn = (e: BeforeUnloadEvent) => {
      if (leaving.current) return;
      e.preventDefault();
      e.returnValue = '';
    };
    const onLink = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
      const to = new URL(a.href, window.location.href);
      if (to.origin !== window.location.origin) return; // a page load: the browser asks
      if (to.pathname === window.location.pathname && to.search === window.location.search) return;
      const ok = window.confirm(
        running
          ? 'Files are still being added to this item. Leave this page and stop them?'
          : 'The files under “Files to add” have not been uploaded yet. Leave this page?',
      );
      if (ok) {
        leaving.current = true; // asked once; the browser need not ask again
        return;
      }
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('beforeunload', warn);
    document.addEventListener('click', onLink, true);
    return () => {
      window.removeEventListener('beforeunload', warn);
      document.removeEventListener('click', onLink, true);
    };
  }, [unsaved, running]);
  // The editor goes away (another page of the site): stop the file on its way and any waiting.
  useEffect(
    () => () => {
      stop.current = true;
      stopWaiting.current?.();
      inFlight.current?.abort();
    },
    [],
  );

  function add(chosen: Chosen[], folder: string): void {
    if (chosen.length === 0) return;
    setSummary('');
    const added: Pending[] = chosen.map((c) => ({
      id: nextId.current++,
      file: c.file,
      name: addedName(folder, c.path),
      status: 'waiting',
      progress: 0,
    }));
    change((q) => enqueue(q, added));
  }

  /** Files dropped from the computer onto `folder` ('' is the top of the item). */
  function addDrop(dt: DataTransfer, folder: string): void {
    const source = dropSource(dt); // now, while the drop lasts
    setReading(true);
    readDrop(source)
      .then((chosen) => add(chosen, folder))
      .catch(() => setSummary('Some of the dropped files could not be read. Try choosing them with “Add files”.'))
      .finally(() => setReading(false));
  }
  const choose = (folder: string) => {
    target.current = folder;
    picker.current?.click();
  };
  const chooseFolder = (folder: string) => {
    target.current = folder;
    folderPicker.current?.click();
  };

  function send(p: Pending): Promise<Outcome> {
    return new Promise<Outcome>((resolve) => {
      const xhr = new XMLHttpRequest();
      inFlight.current = xhr;
      const q = new URLSearchParams({ identifier, name: p.name });
      xhr.open('PUT', `/api/items/files/upload?${q.toString()}`);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && e.total > 0) update(p.id, { progress: Math.round((e.loaded / e.total) * 100) });
      };
      // Every byte is sent; the archive is now storing it.
      xhr.upload.onload = () => update(p.id, { status: 'finishing', progress: 100 });
      xhr.onload = () => {
        let body: { ok?: unknown; error?: unknown; retryAfter?: unknown } = {};
        try {
          body = JSON.parse(xhr.responseText) as typeof body;
        } catch {
          /* not JSON: answered below from the status */
        }
        if (xhr.status === 200 && body.ok === true) return resolve({ ok: true });
        resolve({
          ok: false,
          status: xhr.status,
          error: typeof body.error === 'string' && body.error ? body.error : `“${p.name}” was not added (HTTP ${xhr.status}).`,
          ...(typeof body.retryAfter === 'number' ? { retryAfter: body.retryAfter } : {}),
        });
      };
      xhr.onerror = () => resolve({ ok: false, status: 0, error: 'Could not reach the server. Please try again.' });
      xhr.onabort = () => resolve({ ok: false, status: 0, error: 'Cancelled.', cancelled: true });
      xhr.send(p.file);
    }).finally(() => {
      inFlight.current = null;
    });
  }

  const wait = (seconds: number) =>
    new Promise<void>((ok) => {
      const t = setTimeout(ok, seconds * 1000);
      stopWaiting.current = () => {
        clearTimeout(t);
        ok();
      };
    }).finally(() => {
      stopWaiting.current = null;
    });

  async function run(): Promise<void> {
    if (runningRef.current || paused) return;
    runningRef.current = true;
    stop.current = false;
    setRunning(true);
    setSummary('');
    let added = 0;
    let failed = 0;
    for (;;) {
      if (stop.current) break;
      const next = queueRef.current.find(
        (p) => p.status === 'waiting' && addVerdict(p.name, filesRef.current, extraRef.current).kind !== 'refused',
      );
      if (!next) break;
      update(next.id, { status: 'sending', progress: 0, note: undefined });
      const r = await send(next);
      if (r.ok) {
        update(next.id, { status: 'done', progress: 100, note: undefined });
        added += 1;
        continue;
      }
      if (r.status === 401) {
        leaving.current = true;
        loginAgain();
        return;
      }
      if (r.status === 429 && !stop.current) {
        // The archive takes only so many changes a minute: wait as it says, then carry on.
        update(next.id, { status: 'waiting', progress: 0, note: r.error });
        await wait(r.retryAfter ?? 30);
        continue;
      }
      update(next.id, { status: 'failed', progress: 0, note: r.error });
      failed += 1;
      if (r.cancelled) break;
    }
    runningRef.current = false;
    setRunning(false);
    if (added > 0) router.refresh();
    const parts = [
      added > 0 ? `Added ${added} ${added === 1 ? 'file' : 'files'}.` : '',
      failed > 0 ? `${failed} ${failed === 1 ? 'file was' : 'files were'} not added; see the list.` : '',
    ].filter(Boolean);
    setSummary(parts.join(' '));
  }

  function cancel(): void {
    stop.current = true;
    stopWaiting.current?.();
    inFlight.current?.abort();
  }
  const retry = (id: number) => {
    update(id, { status: 'waiting', progress: 0, note: undefined });
    void run();
  };
  const remove = (id: number) => change((q) => q.filter((p) => p.id !== id));
  const clear = () => {
    change((q) => q.filter((p) => p.status === 'sending' || p.status === 'finishing'));
    setSummary('');
  };

  const sendable = queue.filter((p) => p.status === 'waiting' && verdictOf(p).kind !== 'refused').length;
  const done = queue.filter((p) => p.status === 'done').length;

  const inputs = (
    <>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        aria-label="Files to add to this item"
        onChange={(e) => {
          add(filesFromInput(e.target.files), target.current);
          e.target.value = ''; // so choosing the same file again is noticed
        }}
      />
      <input
        ref={folderPicker}
        type="file"
        multiple
        hidden
        aria-label="A folder to add to this item"
        onChange={(e) => {
          add(filesFromInput(e.target.files), target.current);
          e.target.value = '';
        }}
      />
    </>
  );

  const what = (p: Pending, v: AddVerdict) => {
    switch (p.status) {
      case 'sending':
        return (
          <span className="fm-add-progress">
            <span className="upload-progress-bar" aria-hidden>
              <span style={{ width: `${p.progress}%` }} />
            </span>
            <span>{p.progress}%</span>
          </span>
        );
      case 'finishing':
        return <span>Saving in the item…</span>;
      case 'done':
        return <span className="fm-add-done">✓ Added</span>;
      case 'failed':
        return <span className="fm-add-refused">{p.note}</span>;
      default:
        if (p.note) return <span>{p.note}</span>;
        if (v.kind === 'refused') return <span className="fm-add-refused">{v.reason}</span>;
        if (v.kind === 'replaces') {
          return (
            <span className="fm-add-replace">
              Replaces the file already there; its earlier version stays in History.
              {v.locked ? ' It stays locked.' : ''}
            </span>
          );
        }
        return <span className="owner-muted">New file</span>;
    }
  };

  const panel =
    queue.length === 0 && !reading && !summary ? null : (
      <section className="fm-add" aria-label="Files to add">
        <h3 className="fm-add-title">Files to add</h3>
        {reading ? <p className="owner-muted">Reading the dropped files…</p> : null}
        {queue.length > 0 ? (
          <table className="meta-table fm-add-table">
            <thead>
              <tr>
                <th scope="col">Name in the item</th>
                <th scope="col">Size</th>
                <th scope="col">What happens</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {queue.map((p) => {
                const v = verdictOf(p);
                return (
                  <tr key={p.id} data-status={p.status}>
                    <td className="fm-name">{p.name}</td>
                    <td className="oh-when">{sizeText(p.file.size)}</td>
                    <td aria-live={p.status === 'sending' ? 'off' : 'polite'}>{what(p, v)}</td>
                    <td className="fm-actions">
                      {p.status === 'failed' ? (
                        <button type="button" className="fm-btn" disabled={paused} title={paused ? 'Choose Done editing or Discard changes first.' : undefined} onClick={() => retry(p.id)} aria-label={`Try ${p.name} again`}>
                          <RotateCcw size={13} aria-hidden /> Retry
                        </button>
                      ) : null}
                      {p.status === 'waiting' || p.status === 'failed' || p.status === 'done' ? (
                        <button
                          type="button"
                          className="fm-btn"
                          disabled={running && p.status === 'waiting'}
                          onClick={() => remove(p.id)}
                          aria-label={`Take ${p.name} off the list`}
                        >
                          <CircleX size={13} aria-hidden />
                        </button>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : null}
        <p className="fm-add-actions">
          {running ? (
            <button type="button" className="fm-btn" onClick={cancel}>
              Cancel
            </button>
          ) : (
            <>
              <button type="button" className="fm-btn" data-tone="go" disabled={sendable === 0 || paused} title={paused ? 'Choose Done editing or Discard changes first.' : undefined} onClick={() => void run()}>
                <Upload size={13} aria-hidden /> {sendable === 1 ? 'Upload 1 file' : `Upload ${sendable} files`}
              </button>
              {queue.length > 0 ? (
                <button type="button" className="fm-btn" onClick={clear}>
                  Clear the list
                </button>
              ) : null}
            </>
          )}
          <span role="status" className="owner-muted">
            {running ? `${done} of ${done + sendable + (queue.some((p) => p.status === 'sending' || p.status === 'finishing') ? 1 : 0)} added` : summary}
          </span>
        </p>
      </section>
    );

  return { add, addDrop, choose, chooseFolder, running, ui: <>{inputs}{panel}</> };
}
