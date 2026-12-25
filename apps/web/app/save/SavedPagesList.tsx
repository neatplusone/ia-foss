'use client';
import { useState } from 'react';

/** The rows of "My web archive", with "Remove from list" and "Show more". Taking a page off the
 *  list never deletes the capture: it stays in the archive like any other. */
interface Entry {
  id: string;
  url: string;
  timestamp: string;
  title: string | null;
  saved: string;
  screenshot: boolean;
}

/** `20261118140355` → `2026-11-18 14:03` (UTC, 24-hour). */
function stamp(ts: string): string {
  return /^\d{14}$/.test(ts)
    ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)} ${ts.slice(8, 10)}:${ts.slice(10, 12)}`
    : ts;
}

export function SavedPagesList({ initial, next }: { initial: Entry[]; next: string | null }) {
  const [pages, setPages] = useState(initial);
  const [more, setMore] = useState(next);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function remove(id: string) {
    if (busy) return;
    setBusy(id);
    setError(null);
    try {
      const res = await fetch('/api/save/mine', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      if (res.ok || res.status === 404) setPages((p) => p.filter((e) => e.id !== id));
      else setError('The page could not be taken off the list. Please try again.');
    } catch {
      setError('The page could not be taken off the list. Please try again.');
    } finally {
      setBusy(null);
    }
  }

  async function showMore() {
    if (!more || busy) return;
    setBusy('more');
    setError(null);
    try {
      const res = await fetch(`/api/save/mine?before=${encodeURIComponent(more)}`, { cache: 'no-store' });
      const d = (await res.json()) as { ok?: boolean; pages?: Entry[]; next?: string | null };
      if (res.ok && d.ok && d.pages) {
        setPages((p) => [...p, ...d.pages!]);
        setMore(d.next ?? null);
      } else setError('More of the list could not be loaded. Please try again.');
    } catch {
      setError('More of the list could not be loaded. Please try again.');
    } finally {
      setBusy(null);
    }
  }

  if (pages.length === 0) return <p className="profile-empty">No saved pages.</p>;
  return (
    <div className="my-web-archive">
      <p className="my-web-archive-note">
        Pages you saved. Only you can see this list. Removing a page from the list does not delete its capture.
      </p>
      {error && (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      )}
      <table>
        <thead>
          <tr>
            <th scope="col">Saved (UTC)</th>
            <th scope="col">Page</th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {pages.map((e) => (
            <tr key={e.id}>
              <td className="my-web-archive-when">{stamp(e.timestamp)}</td>
              <td className="my-web-archive-page">
                <a href={`/web/${e.timestamp}/${e.url}`}>{e.title || e.url}</a>
                {e.title ? <span className="my-web-archive-url">{e.url}</span> : null}
                {e.screenshot ? (
                  <a
                    className="my-web-archive-shot"
                    href={`/api/save/screenshot?url=${encodeURIComponent(e.url)}&ts=${e.timestamp}`}
                    target="_blank"
                    rel="noopener"
                  >
                    Screenshot
                  </a>
                ) : null}
              </td>
              <td>
                <button type="button" className="btn btn-small" disabled={busy !== null} onClick={() => remove(e.id)}>
                  Remove from list
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {more && (
        <p>
          <button type="button" className="btn" disabled={busy !== null} onClick={showMore}>
            Show more
          </button>
        </p>
      )}
    </div>
  );
}
