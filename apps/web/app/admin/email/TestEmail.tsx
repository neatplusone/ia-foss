'use client';

import { useState } from 'react';

/**
 * Administration → Email: the "Send a test email" form. Goes to the administrator's own address
 * unless another is typed. The answer is shown underneath, in the server's plain words.
 */
export function TestEmail({ ownAddress, enabled }: { ownAddress: string; enabled: boolean }) {
  const [other, setOther] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string; at: string } | null>(null);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (!enabled || busy) return;
    setBusy(true);
    setResult(null);
    const at = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    try {
      const res = await fetch('/api/admin/mail/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(other.trim() ? { to: other.trim() } : {}),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string };
      setResult({
        ok: res.ok && data.ok === true,
        text: data.message || data.error || 'The test email could not be sent. Please try again.',
        at,
      });
    } catch {
      setResult({ ok: false, text: 'This page could not reach the archive. Check your connection and try again.', at });
    } finally {
      setBusy(false);
    }
  }

  const target = other.trim() || ownAddress;
  return (
    <>
      <form onSubmit={send} className="admin-search admin-mail-form">
        <input
          type="email"
          value={other}
          onChange={(e) => setOther(e.target.value)}
          placeholder={ownAddress ? `Another address (leave empty for ${ownAddress})` : 'Address to send to'}
          aria-label="Send to another address (optional)"
          autoComplete="off"
          maxLength={254}
          disabled={!enabled || busy}
        />
        <button type="submit" className="btn" disabled={!enabled || busy || !target}>
          {busy ? 'Sending…' : 'Send a test email'}
        </button>
      </form>
      {enabled && !busy && !result && target && (
        <p className="acct-note">
          The message goes to <b>{target}</b>.
        </p>
      )}
      {busy && (
        <p className="acct-note" role="status">
          Sending. This takes up to ten seconds if the mail server does not answer.
        </p>
      )}
      {result && (
        <p className={result.ok ? 'notice' : 'flag-error'} role={result.ok ? 'status' : 'alert'}>
          {result.ok ? '' : 'Not sent. '}
          {result.text} <span className="admin-mail-when">({result.at})</span>
        </p>
      )}
    </>
  );
}
