'use client';
import { copyText } from '../../lib/copy-text';
import { useState } from 'react';
import { revealSecretAction, regenerateKeypairAction } from './actions';

/**
 * The two key boxes of archive.org's S3 keys page, each with COPY, and the
 * "Destroy Old Keys - Generate New Keys" button guarded by its checkbox. The secret is fetched only
 * when its owner asks (a server action that re-checks the session), then held for this view.
 */
export function S3Keys(props: { accessKey: string; host: string }) {
  const [accessKey, setAccessKey] = useState(props.accessKey);
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState<'' | 'reveal' | 'regen'>('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [sure, setSure] = useState(false);
  const [copied, setCopied] = useState('');

  async function fetchSecret(): Promise<string | null> {
    setError('');
    setBusy('reveal');
    const r = await revealSecretAction();
    setBusy('');
    if (!r.ok || !r.secret) {
      setError(r.error || 'Could not show the secret key.');
      return null;
    }
    // The key may have been replaced in another tab since this page loaded: always show the access
    // key that belongs to the secret just fetched.
    if (r.accessKey) setAccessKey(r.accessKey);
    setSecret(r.secret);
    return r.secret;
  }

  async function copy(which: 'access' | 'secret') {
    const text = which === 'access' ? accessKey : (secret ?? (await fetchSecret()));
    if (!text) return;
    try {
      if (!(await copyText(text))) return;
      setCopied(which);
      setTimeout(() => setCopied(''), 1500);
    } catch {
      /* clipboard unavailable — the value is on screen to copy by hand */
    }
  }

  async function regenerate() {
    if (!sure) return;
    setError('');
    setNote('');
    setBusy('regen');
    const r = await regenerateKeypairAction();
    setBusy('');
    if (!r.ok || !r.secret || !r.accessKey) {
      setError(r.error || 'Could not generate new keys.');
      return;
    }
    setAccessKey(r.accessKey);
    setSecret(r.secret);
    setSure(false);
    setNote('New keys generated. Your previous keys no longer work anywhere.');
  }

  return (
    <>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {note ? (
        <p className="notice" role="status">
          {note}
        </p>
      ) : null}

      <label className="s3keys-label" htmlFor="s3-access">
        Your S3 access key
      </label>
      <div className="s3keys-box">
        <input id="s3-access" type="text" readOnly value={accessKey} onFocus={(e) => e.target.select()} />
        <button type="button" onClick={() => copy('access')}>
          {copied === 'access' ? 'COPIED' : 'COPY'}
        </button>
      </div>

      <label className="s3keys-label" htmlFor="s3-secret">
        Your S3 secret key
      </label>
      <div className="s3keys-box">
        <input
          id="s3-secret"
          type="text"
          readOnly
          value={secret ?? ''}
          placeholder="Hidden — press SHOW to see it"
          onFocus={(e) => e.target.select()}
        />
        {secret ? (
          <button type="button" onClick={() => setSecret(null)}>
            HIDE
          </button>
        ) : (
          <button type="button" onClick={() => void fetchSecret()} disabled={busy !== ''}>
            SHOW
          </button>
        )}
        <button type="button" onClick={() => copy('secret')} disabled={busy !== ''}>
          {copied === 'secret' ? 'COPIED' : 'COPY'}
        </button>
      </div>

      <div className="s3keys-regen">
        <input
          type="checkbox"
          checked={sure}
          onChange={(e) => setSure(e.target.checked)}
          aria-label="Yes, destroy my current keys"
        />
        <button type="button" onClick={regenerate} disabled={!sure || busy !== ''}>
          {busy === 'regen' ? 'Generating…' : 'Destroy Old Keys - Generate New Keys'}
        </button>
      </div>
      <p className="s3keys-hint">
        Tick the box first. Your current keys stop working immediately, including in any script or
        program that uses them.
      </p>

      <h2 className="s3keys-sub">What these keys are for</h2>
      <p>
        They let a script or another program upload to this archive as you, instead of the{' '}
        <a href="/upload">upload form</a>. Treat the secret key like a password.
      </p>
      <pre className="code-block">
        <code>{`# Upload one file with your keys (same request style as archive.org):
curl -X PUT \\
  -H "authorization: LOW ${accessKey}:<your-secret-key>" \\
  -H "x-archive-auto-make-bucket: 1" \\
  -H "x-archive-meta-title: My Item" \\
  -H "x-archive-meta-mediatype: texts" \\
  --data-binary @file.pdf \\
  "https://<this archive's upload address>/my-identifier/file.pdf"`}</code>
      </pre>
      <p className="notice">
        Do not use the <code>ia</code> command-line tool for this: it always uploads to archive.org
        itself, even when told to use another address, so your files could end up there instead of
        here.
      </p>
    </>
  );
}
