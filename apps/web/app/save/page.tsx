import { SavePageNow } from '../components/SavePageNow';

/** Dedicated Save Page Now page — the same panel the Wayback homepage offers,
 *  on its own route. Native capture with this instance's own crawler (Phase 5 /
 *  D31): a local snapshot (source=native), never claiming Internet Archive
 *  provenance. */
export default function SavePage() {
  return (
    <main className="content">
      <div className="container" style={{ maxWidth: 640 }}>
        <SavePageNow />
        <p className="save-footnote">
          The page is saved as the server sent it, with the stylesheets, scripts and images it
          names; pages that build themselves with JavaScript may look incomplete. The capture is
          stored in this archive only — it is not sent to or taken from the Internet Archive.
        </p>
      </div>
    </main>
  );
}
