'use client';
import { LocalTime } from '../../components/LocalTime';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';

interface Job {
  id: string;
  status: string;
  filesTotal: number;
  filesDone: number;
  filesFailed: number;
  filesRemoved: number;
  bytesTotal: string;
  bytesDone: string;
  note: string | null;
  created: string;
  finished: string | null;
}
const STATUS: Record<string, string> = {
  queued: 'Waiting to start',
  running: 'Sending',
  done: 'Sent',
  failed: 'Not completed',
  canceled: 'Stopped',
};

/** Owner control on the Manage page: put a copy of this item on archive.org, and see how it went. */
export function SendToArchiveOrg({ identifier, connected, isPublic }: { identifier: string; connected: boolean; isPublic: boolean }) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [removeExtra, setRemoveExtra] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = jobs.some((j) => j.status === 'queued' || j.status === 'running');

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/items/push?identifier=${encodeURIComponent(identifier)}`, { cache: 'no-store' });
      const data = (await res.json()) as { jobs?: Job[] };
      if (res.ok && Array.isArray(data.jobs)) setJobs(data.jobs);
    } catch {
      /* keep what is shown */
    }
  }, [identifier]);
  useEffect(() => {
    if (connected) void load();
  }, [connected, load]);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [active, load]);

  async function post(body: Record<string, unknown>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/items/push', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) setError(data.error || 'That did not work. Please try again.');
      await load();
    } catch {
      setError('That did not work. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  if (!connected) {
    return (
      <p className="owner-muted">
        This archive can put a copy of this item on archive.org for you, under your own account
        there. <Link href="/account/archive-org">Connect your archive.org account</Link> first.
      </p>
    );
  }
  const last = jobs[0];
  return (
    <>
      <p className="owner-muted">
        Puts a copy of this item’s files and description on archive.org under the same name,{' '}
        <a href={`https://archive.org/details/${encodeURIComponent(identifier)}`} target="_blank" rel="noopener noreferrer">
          archive.org/details/{identifier}
        </a>
        . Sending again later sends only what has changed. An item cannot be fully deleted from
        archive.org afterwards.
      </p>
      {!isPublic ? (
        <p className="notice">Only public items can be sent, because everything on archive.org is public.</p>
      ) : (
        <>
          <label className="checkbox">
            <input type="checkbox" checked={removeExtra} onChange={(e) => setRemoveExtra(e.target.checked)} disabled={active} />
            <span>Also remove files from archive.org that this item does not have here (files archive.org made itself are kept)</span>
          </label>
          <p>
            <button type="button" className="btn btn-primary" disabled={busy || active} onClick={() => post({ identifier, removeExtra })}>
              {last ? 'Send again' : 'Send to archive.org'}
            </button>
          </p>
        </>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {jobs.length > 0 && (
        <ul className="owner-links" aria-live="polite">
          {jobs.map((j) => (
            <li key={j.id}>
              <b>{STATUS[j.status] ?? j.status}</b> · <LocalTime at={j.created} /> · {j.filesDone} of {j.filesTotal} files
              {j.filesFailed > 0 ? `, ${j.filesFailed} failed` : ''}
              {j.filesRemoved > 0 ? `, ${j.filesRemoved} removed there` : ''}
              {j.note ? ` — ${j.note}` : ''}{' '}
              {(j.status === 'queued' || j.status === 'running') && (
                <button type="button" className="btn-ghost" disabled={busy} onClick={() => post({ stop: j.id })}>
                  Stop
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
