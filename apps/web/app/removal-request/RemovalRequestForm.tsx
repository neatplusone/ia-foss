'use client';
import { useState } from 'react';

const RELATIONS = [
  { key: 'owner', label: 'I own or run this site' },
  { key: 'about_me', label: 'The page shows personal information about me' },
  { key: 'other', label: 'Another reason' },
];
const EXTENTS = [
  { key: 'page', label: 'Only this address' },
  { key: 'site', label: 'The whole site' },
];

export function RemovalRequestForm({ address: initial }: { address: string }) {
  const [address, setAddress] = useState(initial);
  const [extent, setExtent] = useState('page');
  const [relation, setRelation] = useState('');
  const [reason, setReason] = useState('');
  const [contact, setContact] = useState('');
  const [website, setWebsite] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);

  if (sent) {
    return (
      <p className="notice" role="status">
        Your request has been received. Someone will read it.{' '}
        {contact ? 'If they need to ask you something, they will write to the address you gave.' : ''}{' '}
        Until it is decided, nothing changes in what this archive shows.
      </p>
    );
  }

  return (
    <form
      className="form-card"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setError('');
        try {
          const res = await fetch('/api/removal-request', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ address, extent, relation, reason, contact, website }),
          });
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          if (res.ok) setSent(true);
          else setError(data.error || 'The request could not be sent. Please try again.');
        } catch {
          setError('The request could not be sent. Please try again.');
        } finally {
          setBusy(false);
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
        <span className="form-hint">The address of the original page, not of the copy here.</span>
      </label>
      <fieldset>
        <legend>What the request covers</legend>
        {EXTENTS.map((x) => (
          <label key={x.key} className="webx-scope">
            <input type="radio" name="extent" checked={extent === x.key} onChange={() => setExtent(x.key)} />
            <span>{x.label}</span>
          </label>
        ))}
      </fieldset>
      <fieldset>
        <legend>How this concerns you</legend>
        {RELATIONS.map((x) => (
          <label key={x.key} className="webx-scope">
            <input type="radio" name="relation" required checked={relation === x.key} onChange={() => setRelation(x.key)} />
            <span>{x.label}</span>
          </label>
        ))}
      </fieldset>
      <label>
        Please explain
        <textarea value={reason} onChange={(e) => setReason(e.target.value)} required minLength={10} maxLength={2000} rows={4} />
        <span className="form-hint">
          Only the people who run this archive read this. Do not include passwords or documents.
        </span>
      </label>
      <label>
        Your email address (optional)
        <input type="email" value={contact} onChange={(e) => setContact(e.target.value)} maxLength={254} autoComplete="email" />
        <span className="form-hint">
          Used only to tell you what was decided, or to ask you about this request. Without it
          nobody can reply to you. It is deleted 90 days after the decision.
        </span>
      </label>
      {/* Not for people: left empty by anyone filling the form in by hand. */}
      <div aria-hidden="true" style={{ position: 'absolute', left: '-9999px', height: 0, overflow: 'hidden' }}>
        <label>
          Website
          <input type="text" tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} />
        </label>
      </div>
      {error && (
        <p className="flag-error" role="alert">
          {error}
        </p>
      )}
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Sending…' : 'Send request'}
        </button>
      </div>
    </form>
  );
}
