'use client';

import { useEffect, useRef, useState } from 'react';
import { ChevronDown, CircleX } from 'lucide-react';

export interface CaptureFacts {
  /** `YYYY-MM-DD hh:mm:ss`, UTC. */
  captured: string;
  status: string;
  type: string;
  /** Stored (compressed) record size in bytes, as the index reports it. */
  bytes: string;
  url: string;
  /** Address of this capture as the original file, '' when the archive does not offer it. */
  exportUrl: string;
  packageUrl: string;
  offlineUrl: string;
  /** Where to ask for this page to be removed ('' when this archive takes no such requests). */
  removalUrl?: string;
  total: number;
  /** SHA-256 of the captured content (hex), '' when unknown. */
  sha256: string;
  /** SHA-1 of the captured content in the form the Wayback Machine lists, '' when unknown. */
  sha1: string;
  /** Plain sentence saying how the capture got here, '' when unknown. */
  origin: string;
}

/**
 * The replay toolbar shell (archive.org's bar above an archived page): lays out the server-rendered
 * parts passed as children and adds the two controls archive.org has at the far right —
 * "About this capture" (the capture's facts) and a close button that takes the toolbar away so the
 * archived page fills the window. A small tab at the top right brings it back.
 */
export function ReplayBar({ children, facts }: { children: React.ReactNode; facts: CaptureFacts }) {
  const [closed, setClosed] = useState(false);
  const [about, setAbout] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!about) return;
    const away = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setAbout(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setAbout(false);
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    // A click inside the archived page lands in the iframe and never reaches this document.
    const blur = () => setAbout(false);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('blur', blur);
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [about]);

  if (closed) {
    return (
      <button
        type="button"
        className="wb-rb-reopen"
        onClick={() => setClosed(false)}
        title="Show the Wayback toolbar"
      >
        Wayback toolbar
      </button>
    );
  }

  return (
    <header className="wb-rb">
      {children}
      <div className="wb-rb-tools" ref={box}>
        <button
          type="button"
          className="wb-rb-close"
          onClick={() => setClosed(true)}
          title="Close this toolbar"
          aria-label="Close this toolbar"
        >
          <CircleX size={18} aria-hidden />
        </button>
        <button
          type="button"
          className="wb-rb-about-btn"
          aria-expanded={about}
          aria-label="About this capture"
          title="About this capture"
          onClick={() => setAbout((v) => !v)}
        >
          <ChevronDown size={11} aria-hidden /> <span>About this capture</span>
        </button>
        {about && (
          <div className="wb-rb-about" role="dialog" aria-label="About this capture">
            <dl>
              <dt>Captured</dt>
              <dd>{facts.captured} UTC</dd>
              <dt>Address</dt>
              <dd className="wb-rb-about-url">{facts.url}</dd>
              <dt>Response</dt>
              <dd>{facts.status}</dd>
              <dt>Type</dt>
              <dd>{facts.type}</dd>
              <dt>Stored size</dt>
              <dd>{facts.bytes}</dd>
              <dt>Captures here</dt>
              <dd>{facts.total.toLocaleString('en-US')} of this address</dd>
              {facts.origin && (
                <>
                  <dt>Source</dt>
                  <dd>{facts.origin}</dd>
                </>
              )}
              {facts.sha256 && (
                <>
                  <dt>Fingerprint</dt>
                  <dd className="wb-rb-about-hash" title="SHA-256 of the captured content">
                    {facts.sha256}
                  </dd>
                </>
              )}
              {facts.sha1 && (
                <>
                  <dt>SHA-1</dt>
                  <dd className="wb-rb-about-hash" title="The same content’s SHA-1, as other web archives list it">
                    {facts.sha1}
                  </dd>
                </>
              )}
            </dl>
            {facts.offlineUrl && (
              <p className="wb-rb-about-export">
                <a href={facts.offlineUrl} rel="noopener noreferrer" download>
                  Download this page to open offline
                </a>{' '}
                — a .zip with the page and the pictures, styles and fonts it shows. Unzip it and
                open index.html in any browser. Scripts and interactive parts are removed.
              </p>
            )}
            {facts.packageUrl && (
              <p className="wb-rb-about-export">
                <a href={facts.packageUrl} rel="noopener noreferrer" download>
                  Download as a web archive (.wacz)
                </a>{' '}
                — the page with everything it shows that was saved here, scripts included, as
                it is stored. Open it in a web archive viewer such as ReplayWeb.page.
              </p>
            )}
            {facts.exportUrl && (
              <p className="wb-rb-about-export">
                <a href={facts.exportUrl} rel="noopener noreferrer" download>
                  {facts.packageUrl ? 'Download only the page’s own file' : 'Download this capture'}
                </a>{' '}
                — exactly as it was saved, without the changes made to show it here.
              </p>
            )}
            {facts.removalUrl && (
              <p className="wb-rb-about-export">
                <a href={facts.removalUrl} target="_top">
                  Ask for this page to be removed
                </a>
              </p>
            )}
            {(facts.sha256 || facts.sha1) && (
              <p className="wb-rb-about-note">
                The fingerprint was recorded when this page was captured. If the stored copy were
                changed afterwards, it would no longer match.
              </p>
            )}
          </div>
        )}
      </div>
    </header>
  );
}
