import Link from 'next/link';
import { Ban } from 'lucide-react';

/**
 * Tombstone for a DARKENED item (moderation HTTP 451 — "removed for legal reasons"), rendered by
 * `/details/{id}` and `/download/{id}` when the ITEMS engine answers its `/metadata` with 451. It
 * deliberately shows NO item metadata, files, uploader, or preview — only the legal notice — so the
 * page never leaks the withheld content.
 *
 * NOTE on HTTP status: Next App Router server components cannot set an arbitrary response status on a
 * full-page render (only `notFound()` → 404). The AUTHORITATIVE 451 is enforced by the ITEMS engine
 * on every data/byte path (download / metadata / compress / ias3 GET); this page is the human-facing
 * tombstone and is served with the normal page status.
 */
export function DarkenedNotice({ identifier }: { identifier: string }) {
  return (
    <main className="content content-flush">
      <div className="container">
        <div className="theater" data-mode="locked" data-empty="true">
          <div className="theater-nopreview theater-locked">
            <Ban size={40} aria-hidden />
            <h2 className="nopreview-head">This item is no longer available</h2>
            <p className="nopreview-line">
              This item has been removed and is no longer available for legal reasons (HTTP 451).
            </p>
            <p className="nopreview-line">
              <code>{identifier}</code>
            </p>
            <Link className="nopreview-btn" href="/">
              Return home <span aria-hidden>→</span>
            </Link>
          </div>
        </div>
      </div>
    </main>
  );
}
