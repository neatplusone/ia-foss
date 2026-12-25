import { SavePageNow } from '../../components/SavePageNow';

/**
 * `/save/{url}` — archive.org's Save Page Now address for a specific URL: the same panel as `/save`
 * with the URL filled in. Reached from the "Save this URL" link on a never-captured page. Nothing is
 * fetched on load; the visitor still has to press Save.
 */
export default async function SaveUrlPage({ params }: { params: Promise<{ url: string[] }> }) {
  const raw = (await params).url.map(decodeURIComponent).join('/');
  // A path cannot carry `//`, so `https://x` arrives as `https:/x` — restore the scheme separator
  // and default to https when no scheme was given.
  const fixed = raw.replace(/^(https?):\/+/i, '$1://');
  const initialUrl = /^https?:\/\//i.test(fixed) ? fixed : `https://${fixed}`;
  return (
    <main className="content">
      <div className="container" style={{ maxWidth: 640 }}>
        <SavePageNow initialUrl={initialUrl} />
        <p className="save-footnote">
          The page is saved as the server sent it, with the stylesheets, scripts and images it
          names; pages that build themselves with JavaScript may look incomplete. The capture is
          stored in this archive only — it is not sent to or taken from the Internet Archive.
        </p>
      </div>
    </main>
  );
}
