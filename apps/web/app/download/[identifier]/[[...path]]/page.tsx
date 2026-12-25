import { loadProblem } from '../../../lib/load-problem';
import { staffAccess } from '../../../lib/staff-access';
import { StaffAccessNotice } from '../../../components/StaffAccessNotice';
import { pageMetadata, pageTitle } from '../../../lib/page-title';
import { notFound, redirect } from 'next/navigation';
import Link from 'next/link';
import { CornerLeftUp, File as FileIcon, FolderArchive, Folder, Lock } from 'lucide-react';
import { compressUrl, downloadUrl, fetchItemForViewer } from '../../../lib/api';
import { DarkenedNotice } from '../../../components/DarkenedNotice';
import { getSession } from '../../../lib/session';
import {
  isItemRestricted,
  lockedFilesOf,
  mintCompressToken,
  tokenForFile,
} from '../../../lib/download-token';
import { getOwnedItem } from '../../../lib/owner-manage';
import {
  fileSourceSummary,
  folderView,
  formatSize,
  parentDirectoryHref,
  pathCrumbs,
  type FlatFile,
} from '../../tree';

export const dynamic = 'force-dynamic';

/** First value of a metadata field (string or string[]). */
function firstStr(v: string | string[] | undefined): string {
  if (v === undefined) return '';
  return String(Array.isArray(v) ? (v[0] ?? '') : v).trim();
}

/** App-relative URL for a folder level in this browser (same origin — followed by <Link>). An
 *  optional `source` applies the original/derivative filter to that level's file listing. */
function browseHref(identifier: string, path: string[], source?: string): string {
  const base = `/download/${encodeURIComponent(identifier)}`;
  const url = path.length ? `${base}/${path.map(encodeURIComponent).join('/')}` : base;
  return source ? `${url}?source=${encodeURIComponent(source)}` : url;
}

/** The source bucket a file belongs to for the filter — two-way, matching the item-wide tally:
 *  anything not explicitly `derivative` (a missing source included) counts as an original. */
function sourceBucket(source?: string): 'original' | 'derivative' {
  return source === 'derivative' ? 'derivative' : 'original';
}

/** `YYYY-MM-DD hh:mm` (UTC; archive.org shows date and time here) from a unix-seconds `mtime` string, else an em dash. */
function mtimeDate(mtime?: string): string {
  if (!mtime) return '—';
  const n = Number(mtime);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return new Date(n * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

/** archive.org's title for this page: "{identifier} directory listing". */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ identifier: string }>;
}) {
  return pageMetadata(pageTitle(`${decodeURIComponent((await params).identifier)} directory listing`));
}

export default async function DownloadBrowser({
  params,
  searchParams,
}: {
  params: Promise<{ identifier: string; path?: string[] }>;
  searchParams?: Promise<{ source?: string; staff?: string }>;
}) {
  const { identifier: rawIdentifier, path: rawPath } = await params;
  const sp = (await searchParams) ?? {};
  const identifier = decodeURIComponent(rawIdentifier);
  // Optional source filter (archive.org parity): ?source=original|derivative narrows the current
  // folder's file listing to that bucket. Anything else is ignored (shows everything).
  const activeSource =
    sp.source === 'original' || sp.source === 'derivative' ? sp.source : null;
  // Catch-all segments arrive percent-encoded (same convention as the Wayback slug route); decode
  // each so it matches the decoded file `name` values the tree is built from.
  const path = (rawPath ?? []).map((seg) => {
    try {
      return decodeURIComponent(seg);
    } catch {
      return seg;
    }
  });

  // Session is loaded ONCE here (before the item fetch) so the owner-aware read can present the
  // viewer's own keypair — a signed-in OWNER (or admin/moderator) browses their OWN private item's
  // files; everyone else is unchanged. It is also reused for the restricted-download wall below.
  const session = await getSession();
  const sessionUserId = session?.user?.id;
  const signedIn = Boolean(sessionUserId);

  const item = await fetchItemForViewer(identifier, sessionUserId);
  // DARKENED item (moderation HTTP 451): render the legal tombstone, never the file browser. (An
  // owner reading their OWN private darkened item lands here too — the tombstone wins over the
  // owner-auth read.)
  if (item.darkened) {
    return <DarkenedNotice identifier={identifier} />;
  }
  // Unknown (or not-visible) identifier → the same "Item cannot be found" 404 as /details.
  if (!item.found && !item.error) notFound();
  const md = item.metadata ?? {};
  const title = firstStr(md.title) || identifier;
  const files = item.files ?? [];

  // Login-gated downloads (archive.org `access-restricted-item`): a public item whose file bytes
  // need a signed-in viewer. `locked` → show a sign-in wall instead of the file table; a signed-in
  // viewer gets signed links the ITEMS engine will honor.
  const restricted = isItemRestricted(md);
  const locked = restricted && !signedIn;
  // Per-file locks (archive.org: "Files marked with lock are not available for download"): a locked
  // file is listed with a lock and no link for everyone except the item's owner, who gets a signed
  // link. The ITEMS engine refuses the bytes regardless of what this page renders. Files made from a
  // locked file (copies, still frames) are locked with it.
  const lockedNames = lockedFilesOf(md, files);
  const owned = item.found ? await getOwnedItem(sessionUserId, identifier) : null;
  const isOwner = Boolean(owned);
  const ownerOfPrivate = owned?.visibility === 'private';
  const staff = item.found && !owned && signedIn
    ? await staffAccess(identifier, sp.staff === '1')
    : { offer: false, granted: false };
  const fileToken = (name: string): string | undefined =>
    tokenForFile(identifier, name, {
      locked: lockedNames,
      isOwner,
      restricted,
      signedIn,
      ownerOfPrivate,
      staffGranted: staff.granted,
    });
  const anyLocked = files.some((f) => lockedNames.has(f.name));

  // archive.org's "View Contents" address is the ZIP's own download address with a trailing
  // slash; here that path names a stored ZIP rather than a folder, so show what is inside it.
  if (path.length > 0 && /\.(zip|tar)$/i.test(path.join('/')) && files.some((f) => f.name === path.join('/'))) {
    redirect(`/view_archive/${encodeURIComponent(identifier)}/${path.map(encodeURIComponent).join('/')}`);
  }

  // A file's own address (`/download/{item}/{file}`) leads to the file, as on archive.org, where it
  // redirects to the server holding the bytes: `ia download`, rclone, wget and plain links all rely
  // on it. A file this visitor may not have keeps the listing, which says why.
  const asFile = path.join('/');
  if (path.length > 0 && !locked && files.some((f) => f.name === asFile)) {
    const token = fileToken(asFile);
    if (!lockedNames.has(asFile) || token) redirect(downloadUrl(identifier, asFile, token));
  }

  const flat: FlatFile[] = files.map((f) => ({
    name: f.name,
    size: f.size,
    format: f.format,
    mtime: f.mtime,
    source: f.source,
  }));
  const view = folderView(flat, path);
  // Item-wide original-vs-derivative tally (archive.org shows "x files · y original" on the files
  // root). Computed over the WHOLE item, not the current folder, and shown at the root only.
  const summary = fileSourceSummary(flat);
  // When a source filter is active, the listing shows only matching files in this folder (folders
  // are structural and hidden). Totals and the summary reflect the filtered set.
  const visibleFiles = activeSource
    ? view.files.filter((f) => sourceBucket(f.source) === activeSource)
    : view.files;
  const visibleFolders = activeSource ? [] : view.folders;
  const visibleBytes = visibleFiles.reduce((sum, f) => sum + (f.size || 0), 0);
  // The clickable path trail is the primary navigation: {title} / Files (Root) / folder 1 / … —
  // the title jumps to the item page, "Files (Root)" to the files root, each folder to that level.
  const crumbs = pathCrumbs(identifier, title, path);

  return (
    <main className="content">
      <div className="container">
        <div className="browser-head">
          <h1>{title}</h1>
          <StaffAccessNotice
            access={staff}
            href={`/download/${encodeURIComponent(identifier)}?staff=1`}
          />
        </div>

        {/* Clickable path trail — item page, files root, then each ancestor folder. The last crumb
            (current folder) is plain text. This replaces the old "Search · Title · Files" bar and
            also serves as the "back to item details" path (via the title crumb). */}
        <nav className="index-crumbs" aria-label="File path">
          {crumbs.map((c, i) => (
            <span key={c.href} className="index-crumb">
              {i > 0 && (
                <span className="crumb-sep" aria-hidden>
                  /
                </span>
              )}
              {c.current ? (
                <span className="crumb-current">{c.label}</span>
              ) : (
                <Link href={c.href}>{c.label}</Link>
              )}
            </span>
          ))}
        </nav>

        {!item.found ? (
          <p className="notice">
            {item.error
              ? loadProblem(item.error, 'This item')
              : 'There is no item at this address.'}
          </p>
        ) : files.length === 0 ? (
          <p className="notice">
            This item has no files yet.
          </p>
        ) : locked ? (
          <div className="notice download-wall">
            <Lock size={28} aria-hidden />
            <p>
              The files in this item are available to logged-in members. Sign in to view and
              download them.
            </p>
            <Link className="nopreview-btn" href="/login">
              Log in <span aria-hidden>→</span>
            </Link>
          </div>
        ) : !view.found ? (
          <p className="notice">
            Folder not found in this item.{' '}
            <Link href={browseHref(identifier, [])}>Back to the item’s file root →</Link>
          </p>
        ) : (
          <>
            {/* Files-root summary: item-wide file counts, with the original/derivative tallies as
                one-click filter links (archive.org parity — narrow the listing to that source), plus
                a "download all as ZIP" of the originals. Shown at the root only; deeper folders keep
                just the per-folder totals row below. */}
            {path.length === 0 && summary.total > 0 && (
              <p className="index-total browser-summary">
                <span>
                  {summary.total} {summary.total === 1 ? 'file' : 'files'}
                </span>
                {summary.original > 0 && (
                  <>
                    {' · '}
                    <Link
                      href={browseHref(identifier, path, 'original')}
                      className={activeSource === 'original' ? 'source-filter active' : 'source-filter'}
                    >
                      {summary.original} original
                    </Link>
                  </>
                )}
                {summary.derivative > 0 && (
                  <>
                    {' · '}
                    <Link
                      href={browseHref(identifier, path, 'derivative')}
                      className={
                        activeSource === 'derivative' ? 'source-filter active' : 'source-filter'
                      }
                    >
                      {summary.derivative} derivative
                    </Link>
                  </>
                )}
                {summary.original > 0 && (
                  <>
                    {' · '}
                    <a
                      className="index-link zip-all"
                      href={compressUrl(
                        identifier,
                        restricted && signedIn
                          ? (mintCompressToken(identifier) ?? undefined)
                          : undefined,
                      )}
                    >
                      <FolderArchive size={14} className="row-glyph" aria-hidden />
                      <span>Download all as ZIP</span>
                    </a>
                  </>
                )}
              </p>
            )}

            {/* Active-filter banner: states the narrowed view and a one-click way back to all files. */}
            {activeSource && (
              <p className="notice source-filter-note">
                Showing only <b>{activeSource}</b> files in this folder.{' '}
                <Link href={browseHref(identifier, path)}>Show all files →</Link>
              </p>
            )}

            <table className="index-table" aria-label="Files and folders">
              <thead>
                <tr>
                  <th className="col-name">Name</th>
                  <th className="col-format">Format</th>
                  <th className="col-source">Source</th>
                  <th className="col-size">Size</th>
                  <th className="col-mtime">Last modified</th>
                </tr>
              </thead>
              <tbody>
                {/* Persistent "Go to parent directory" row (archive.org muscle memory) — always
                    the first row. In a subfolder it climbs one level; at the root it goes to the
                    item's /details page. */}
                <tr className="index-parent">
                  <td className="col-name">
                    <Link href={parentDirectoryHref(identifier, path)} className="index-link">
                      <CornerLeftUp size={16} className="row-glyph" aria-hidden />
                      <span>Go to parent directory</span>
                    </Link>
                  </td>
                  <td className="col-format">—</td>
                  <td className="col-source">—</td>
                  <td className="col-size">—</td>
                  <td className="col-mtime">—</td>
                </tr>

                {visibleFolders.map((folder) => (
                  <tr key={`d/${folder.name}`} className="index-folder">
                    <td className="col-name">
                      <Link href={browseHref(identifier, folder.path)} className="index-link">
                        <Folder size={16} className="row-glyph folder-glyph" aria-hidden />
                        <span>{folder.name}/</span>
                      </Link>
                    </td>
                    <td className="col-format">
                      {folder.fileCount} {folder.fileCount === 1 ? 'file' : 'files'}
                    </td>
                    <td className="col-source">—</td>
                    <td className="col-size">{formatSize(folder.size) || '—'}</td>
                    <td className="col-mtime">{mtimeDate(folder.mtime)}</td>
                  </tr>
                ))}

                {visibleFiles.map((f) => (
                  <tr key={`f/${f.path}`} className="index-file">
                    <td className="col-name">
                      {/* Bytes come from the download origin (CONTRACT §5) — a plain cross-origin
                          anchor, never a Next <Link>. */}
                      {lockedNames.has(f.path) && !isOwner ? (
                        <span className="index-link index-locked" title="Not available for download">
                          <Lock size={16} className="row-glyph" aria-label="Locked" />
                          <span>{f.name}</span>
                        </span>
                      ) : (
                        <a
                          href={downloadUrl(identifier, f.path, fileToken(f.path))}
                          className="index-link"
                        >
                          {lockedNames.has(f.path) ? (
                            <Lock size={16} className="row-glyph" aria-label="Locked (only you can download)" />
                          ) : (
                            <FileIcon size={16} className="row-glyph" aria-hidden />
                          )}
                          <span>{f.name}</span>
                        </a>
                      )}
                      {/\.(zip|tar)$/i.test(f.path) && !(lockedNames.has(f.path) && !isOwner) && (
                        // archive.org: `name.zip (View Contents)` — only the two words are the
                        // link, and it points at the ZIP's own address with a trailing slash.
                        <span className="index-view-contents">
                          {' ('}
                          <a
                            href={`/download/${encodeURIComponent(identifier)}/${f.path
                              .split('/')
                              .map(encodeURIComponent)
                              .join('/')}/`}
                          >
                            View Contents
                          </a>
                          )
                        </span>
                      )}
                    </td>
                    <td className="col-format">{f.format ?? '—'}</td>
                    {/* Source is a filter link: click "original"/"derivative" to see only that bucket. */}
                    <td className="col-source">
                      <Link
                        href={browseHref(identifier, path, sourceBucket(f.source))}
                        className={
                          activeSource === sourceBucket(f.source)
                            ? 'source-filter active'
                            : 'source-filter'
                        }
                      >
                        {f.source || 'original'}
                      </Link>
                    </td>
                    <td className="col-size">{formatSize(f.size) || '—'}</td>
                    <td className="col-mtime">{mtimeDate(f.mtime)}</td>
                  </tr>
                ))}

                {visibleFiles.length === 0 && visibleFolders.length === 0 && (
                  <tr className="index-file">
                    <td className="col-name" colSpan={5}>
                      No {activeSource} files in this folder.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>

            {anyLocked && (
              <p className="index-total index-lock-note">
                <Lock size={14} className="row-glyph" aria-hidden /> Files marked with lock are not
                available for download.{isOwner ? ' As the owner, you can still download them.' : ''}
              </p>
            )}

            <p className="index-total">
              {view.fileCount} {view.fileCount === 1 ? 'file' : 'files'}
              {formatSize(view.totalSize) ? ` · ${formatSize(view.totalSize)}` : ''}
              {path.length === 0 ? ' in this item' : ' in this folder'}
            </p>
          </>
        )}
      </div>
    </main>
  );
}
