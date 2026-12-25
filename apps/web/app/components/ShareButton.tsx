'use client';

import { copyText } from '../lib/copy-text';
import { useEffect, useRef, useState } from 'react';
import { Share2, X } from 'lucide-react';

/**
 * Share action for the details header. Opens a small box under the button holding the page's link
 * in a read-only field (selected, so Ctrl+C works at once) and a Copy button. No backend, no
 * tracking, and never a browser prompt box: an archive reached over plain http has no clipboard
 * API, and a prompt box there blocks the whole page. Escape, a click outside or the close button
 * shuts it. Purely client-side, so it lives in its own `'use client'` island.
 */
export function ShareButton() {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const wrapRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    function onDocClick(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setOpen(false);
        buttonRef.current?.focus();
      }
    }
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // Select the link as soon as the box is shown, so it can be copied by hand straight away.
  useEffect(() => {
    if (!open) return;
    fieldRef.current?.focus();
    fieldRef.current?.select();
  }, [open, url]);

  function toggle() {
    if (!open) {
      setUrl(window.location.href);
      setState('idle');
    }
    setOpen((o) => !o);
  }

  async function copy() {
    let ok = false;
    try {
      ok = await copyText(url);
    } catch {
      ok = false;
    }
    setState(ok ? 'copied' : 'failed');
    // Leave the link selected either way: if copying was refused, Ctrl+C still works.
    fieldRef.current?.focus();
    fieldRef.current?.select();
  }

  return (
    <div className="share-wrap" ref={wrapRef}>
      <button
        type="button"
        ref={buttonRef}
        className={`item-action${open ? ' share-open' : ''}`}
        onClick={toggle}
        aria-expanded={open}
        aria-haspopup="dialog"
        title="Share a link to this page"
      >
        <Share2 size={18} aria-hidden />
        <span>Share</span>
      </button>

      {open && (
        <div className="share-pop" role="dialog" aria-label="Share this page">
          <div className="share-pop-head">
            <span>Share this page</span>
            <button
              type="button"
              className="share-close"
              onClick={() => {
                setOpen(false);
                buttonRef.current?.focus();
              }}
              aria-label="Close"
              title="Close"
            >
              <X size={16} aria-hidden />
            </button>
          </div>
          <div className="share-row">
            <input
              ref={fieldRef}
              className="share-input"
              type="text"
              readOnly
              value={url}
              aria-label="Link to this page"
              onFocus={(e) => e.currentTarget.select()}
            />
            <button type="button" className="share-copy" onClick={copy}>
              Copy
            </button>
          </div>
          <p className="share-note" role="status">
            {state === 'copied'
              ? 'Link copied.'
              : state === 'failed'
                ? 'Could not copy. The link is selected: press Ctrl+C (⌘C on a Mac).'
                : ''}
          </p>
        </div>
      )}
    </div>
  );
}
