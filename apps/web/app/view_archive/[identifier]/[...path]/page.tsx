import { pageMetadata, pageTitle } from '../../../lib/page-title';
import { notFound } from 'next/navigation';
import Link from 'next/link';
import {
  archiveMemberUrl,
  downloadUrl,
  fetchArchiveListingForViewer,
  fetchItemForViewer,
} from '../../../lib/api';
import { DarkenedNotice } from '../../../components/DarkenedNotice';
import { getSession } from '../../../lib/session';
import { isItemRestricted, lockedFilesOf, tokenForFile } from '../../../lib/download-token';
import { getOwnedItem } from '../../../lib/owner-manage';
import { formatSize } from '../../../download/tree';

export const dynamic = 'force-dynamic';

/**
 * `/view_archive/{identifier}/{file.zip}` — archive.org's "View Contents": the files inside a
 * stored ZIP, each one openable on its own without downloading the whole archive. The listing and
 * the member bytes come from the ITEMS engine, which applies the same access rules as a download of
 * the ZIP (private items, the sign-in wall, per-file locks).
 */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ identifier: string; path: string[] }>;
}) {
  const { path } = await params;
  let name = path[path.length - 1] ?? '';
  try {
    name = decodeURIComponent(name);
  } catch {
    /* keep the raw segment */
  }
  return pageMetadata(pageTitle(`listing of ${name}`));
}

export default async function ViewArchivePage({
  params,
}: {
  params: Promise<{ identifier: string; path: string[] }>;
}) {
  const { identifier: rawIdentifier, path: rawPath } = await params;
  const identifier = decodeURIComponent(rawIdentifier);
  const archive = rawPath
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    })
    .join('/');
  if (!/\.(zip|tar)$/i.test(archive)) notFound();

  const session = await getSession();
  const sessionUserId = session?.user?.id;
  const signedIn = Boolean(sessionUserId);
  const item = await fetchItemForViewer(identifier, sessionUserId);
  if (item.darkened) return <DarkenedNotice identifier={identifier} />;
  if (!item.found || !(item.files ?? []).some((f) => f.name === archive)) notFound();

  const md = item.metadata ?? {};
  const restricted = isItemRestricted(md);
  const lockedNames = lockedFilesOf(md, item.files ?? []);
  const owned = await getOwnedItem(sessionUserId, identifier);
  const isOwner = Boolean(owned);
  const token = tokenForFile(identifier, archive, {
    locked: lockedNames,
    isOwner,
    restricted,
    signedIn,
    ownerOfPrivate: owned?.visibility === 'private',
  });
  const listing = await fetchArchiveListingForViewer(identifier, archive, token, sessionUserId);
  const files = listing.entries.filter((e) => !e.directory);
  const totalBytes = files.reduce((n, e) => n + e.size, 0);
  const enc = encodeURIComponent(identifier);

  return (
    <main className="content">
      <div className="container">
        <nav className="breadcrumb index-crumbs" aria-label="Location">
          <Link href={`/details/${enc}`}>{identifier}</Link>
          <span className="crumb-sep"> / </span>
          <Link href={`/download/${enc}`}>files</Link>
          <span className="crumb-sep"> / </span>
          <span className="crumb-current">{archive}</span>
        </nav>
        {!listing.ok ? (
          <p className="notice">
            {listing.status === 403
              ? restricted && !signedIn
                ? 'Sign in to look inside this archive.'
                : 'This archive is locked and its contents are not available.'
              : listing.status === 422
                ? `This archive cannot be read: ${listing.error ?? 'it may be damaged'}.`
                : 'The contents of this archive are not available right now.'}{' '}
            {listing.status !== 403 && (
              <a href={downloadUrl(identifier, archive, token)}>Download the whole archive</a>
            )}
          </p>
        ) : (
          <>
            {listing.truncated && (
              <p className="notice">
                Showing the first {listing.entries.length.toLocaleString('en-US')} of{' '}
                {listing.total.toLocaleString('en-US')} entries.
              </p>
            )}
            {listing.asOwner && (
              <p className="notice">
                This item is private. Files inside it cannot be opened from this page yet; download
                the whole archive with your upload key instead.
              </p>
            )}
            {/* archive.org's listing: a narrow table under a grey title band; folders are plain
                text, files link to their own address, sizes are exact byte counts. */}
            <table className="va-table">
              <caption>
                listing of{' '}
                <a href={downloadUrl(identifier, archive, token)} title="Download the whole archive">
                  {archive.split('/').pop()}
                </a>
              </caption>
              <thead>
                <tr>
                  <th>file</th>
                  <th>timestamp</th>
                  <th className="va-size">size</th>
                </tr>
              </thead>
              <tbody>
                {listing.entries.map((e) => (
                  <tr key={e.name}>
                    <td>
                      {e.directory ? (
                        e.name.replace(/\/$/, '')
                      ) : e.readable && !listing.asOwner ? (
                        // Bytes come from the download origin — a plain anchor, never a Next <Link>.
                        <a href={archiveMemberUrl(identifier, archive, e.name, token)}>{e.name}</a>
                      ) : listing.asOwner ? (
                        e.name
                      ) : (
                        <span title="Encrypted or packed in a way that cannot be opened here. Download the whole archive instead.">
                          {e.name}
                        </span>
                      )}
                    </td>
                    <td className="va-time">{e.modified ?? ''}</td>
                    <td className="va-size">{e.directory ? '' : e.size}</td>
                  </tr>
                ))}
                {listing.entries.length === 0 && (
                  <tr>
                    <td colSpan={3}>This archive is empty.</td>
                  </tr>
                )}
              </tbody>
            </table>
            <p className="va-summary">
              {files.length.toLocaleString('en-US')} file{files.length === 1 ? '' : 's'},{' '}
              {formatSize(totalBytes) || '0 B'} unpacked
            </p>
          </>
        )}
      </div>
    </main>
  );
}
