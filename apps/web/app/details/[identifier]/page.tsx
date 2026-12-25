import { loadProblem } from '../../lib/load-problem';
import { importNotice, importStateOf } from '../../lib/import-state';
import { staffAccess } from '../../lib/staff-access';
import { StaffAccessNotice } from '../../components/StaffAccessNotice';
import { currentHandleFor } from '../../lib/handle-change';
import { getUserByUsername } from '../../lib/profile';
import { currentVisitor } from '../../lib/items-fetch';
import type { Metadata } from 'next';
import { pageMetadata, pageTitle, previewText } from '../../lib/page-title';
import { notFound, redirect } from 'next/navigation';
import { isOpenRegistration } from '../../lib/session';
import Link from 'next/link';
import { headers } from 'next/headers';
import { History, Pencil, Settings, User } from 'lucide-react';
import { FlagButton } from './FlagButton';
import {
  ColumnsLogo,
  DownloadIcon,
  EyeIcon,
  StarIcon,
} from '../../components/icons';
import { ShareButton } from '../../components/ShareButton';
import { collectionName } from '../../lib/collection-name';
import { languageName } from '../../lib/language-name';
import { mediaType } from '../../lib/media';
import {
  compressUrl,
  downloadUrl,
  fetchCollectionStats,
  fetchItem,
  fetchItemForViewer,
  fetchSearch,
  formatStorageSize,
  recordView,
  thumbnailUrl,
} from '../../lib/api';
import { FacetRail } from '../../components/FacetRail';
import { Pager } from '../../components/Pager';
import { SearchResultsView } from '../../search/SearchResultsView';
import { pickAudioCovers, pickImages, pickPdfText, pickPreview, readerDownloads } from '../../lib/preview';
import { formatSize, theaterMode } from '../../download/tree';
import { audioPlayPreference, audioTrackNames, getStatsToggles, zipDownloadEnabled, reviewsEnabled, listsEnabled } from '../../lib/stats';
import { getSession } from '../../lib/session';
import {
  isItemRestricted,
  mintCompressToken,
  lockedFilesOf,
  tokenForFile,
} from '../../lib/download-token';
import { getFavoriteState } from '../../lib/favorites';
import { getListMembershipForItem } from '../../lib/lists';
import { getReviewSummary, getUserReview, listReviews } from '../../lib/reviews';
import { ReviewsSection } from './ReviewsSection';
import { pickAudioTracks } from './audio';
import { AudioTheater } from './AudioTheater';
import { audioItemPlaysAsVideo, pickVideoTracks, resolveVideoTracks, selectVideoTrack } from './video';
import { VideoTheater } from './VideoTheater';
import { ItemDescription } from '../../lib/description-html';
import { printableUploader, uploaderHandleFor } from '../../lib/uploader-link';
import { ImageCarousel } from './ImageCarousel';
import { getEditableItem } from '../../lib/owner-manage';
import { isHttpUrl, licenseLabel } from '../../lib/item-edit';
import { DownloadOptions, type DownloadFile } from './DownloadOptions';
import { waveformPictures } from './download-options';
import { PdfViewer } from './PdfViewer';
import { CollectionIcon } from './CollectionIcon';
import { FavoriteButton } from './FavoriteButton';
import { AddToListButton } from './AddToListButton';
import { ProfileView } from './ProfileView';
import { DarkenedNotice } from '../../components/DarkenedNotice';
import { subjectParts } from '../../lib/subjects';

/** archive.org's link for a topic or creator: a search for that exact field value. */
function fieldSearchHref(field: 'subject' | 'creator', value: string): string {
  return `/search?query=${encodeURIComponent(`${field}:"${value.replace(/"/g, '')}"`)}`;
}

export const dynamic = 'force-dynamic';

/** A metadata value is a string or string[]; collapse to a flat list of trimmed strings. */
function values(v: string | string[] | undefined): string[] {
  if (v === undefined) return [];
  return (Array.isArray(v) ? v : [v]).map((s) => String(s).trim()).filter(Boolean);
}
function first(v: string | string[] | undefined): string {
  return values(v)[0] ?? '';
}

/** Humanize a raw metadata key (e.g. `collection-type` → `Collection type`). */
function humanize(key: string): string {
  const spaced = key.replace(/[-_]+/g, ' ').trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Just the `YYYY-MM-DD` of a `YYYY-MM-DD hh:mm:ss`-style stamp, else the value unchanged. */
function dateOnly(v: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(v.trim());
  return m ? m[1]! : v;
}

/** `YYYY-MM-DD` (UTC) from a unix-seconds timestamp, else ''. */
function isoDateUTC(unixSeconds: number | undefined): string {
  if (unixSeconds === undefined || !Number.isFinite(unixSeconds) || unixSeconds <= 0) return '';
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}

/** Keys the layout renders explicitly (byline, tags, sidebar, …) — excluded from the
 *  generic key/value table so nothing is shown twice. */
const CONSUMED_KEYS = new Set([
  'title',
  'mediatype',
  'identifier', // shown explicitly as its own row; the serializer injects it into metadata too
  'creator',
  'subject',
  'description',
  'collection',
  'downloads',
  'date',
  'publicdate',
  'addeddate', // shown once, as the "Addeddate" row
  'x-archive-source',
  'x-archive-source-identifier', // where an import came from: shown under Provenance
  'uploader', // an email address on archive.org; never shown here
  'curation', // archive.org's internal review notes
]);

/**
 * Tab title and link preview: "Title : Creator — Site" (archive.org's shape). Read ANONYMOUSLY on
 * purpose — a private, removed or missing item never puts its title into a title or a preview.
 */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ identifier: string }>;
}): Promise<Metadata> {
  const identifier = decodeURIComponent((await params).identifier);
  if (identifier.startsWith('@')) return pageMetadata(pageTitle(identifier));
  const item = await fetchItem(identifier);
  if (!item.found || item.darkened) return pageMetadata(pageTitle(identifier));
  const md = item.metadata ?? {};
  return pageMetadata(
    pageTitle(first(md.title) || identifier, first(md.creator)),
    previewText(first(md.description)),
  );
}

export default async function DetailsPage({
  params,
  searchParams,
}: {
  params: Promise<{ identifier: string }>;
  searchParams?: Promise<{
    tab?: string;
    mediatype?: string;
    sort?: string;
    /** Collection pages: search within the collection, and the results page. */
    query?: string;
    page?: string;
    list?: string;
    webamp?: string;
    /** A video item: the file to open the player on (`/details/{id}/{file}` lands here). */
    file?: string;
    /** `1` = a moderator/administrator asks to open this private item's files (recorded). */
    staff?: string;
  }>;
}) {
  const { identifier: rawIdentifier } = await params;
  const sp = (await searchParams) ?? {};
  const identifier = decodeURIComponent(rawIdentifier);

  // Profile branch: archive.org renders user profiles at /details/@handle. Item rendering below is
  // untouched; the @-prefix routes to the profile view instead.
  if (identifier.startsWith('@')) {
    // An address its holder has since changed leads to their page at the new one.
    if (!(await getUserByUsername(identifier.slice(1)))) {
      const moved = await currentHandleFor(identifier.slice(1));
      if (moved) redirect(`/details/@${moved}`);
    }
    return <ProfileView handle={identifier.slice(1)} tab={sp.tab} list={sp.list} />;
  }

  // Session is loaded ONCE here (before the item fetch) so the owner-aware read can present the
  // viewer's own keypair, and so favorites/reviews/restricted below reuse the same session. A
  // signed-in OWNER (or admin/moderator) sees their OWN private item; everyone else is unchanged.
  const session = await getSession();
  const sessionUserId = session?.user?.id;
  const signedIn = Boolean(sessionUserId);

  const item = await fetchItemForViewer(identifier, sessionUserId);
  // No such item (or one this viewer may not see): archive.org's "Item cannot be found" page with a
  // real 404 — never an empty item shell that makes any typed identifier look like it exists. A
  // transport error (engine down) is NOT a 404; it keeps the shell with its notice below.
  if (!item.found && !item.darkened && !item.error) notFound();
  // DARKENED item (moderation HTTP 451): the ITEMS engine withholds its metadata/files. Render the
  // legal tombstone and NOTHING else — no view count, no metadata, no preview, no download links.
  // (An owner reading their OWN private darkened item also lands here — the 451 tombstone wins over
  // the owner-auth read; it never bypasses the legal block.)
  if (item.darkened) {
    return <DarkenedNotice identifier={identifier} />;
  }
  const md = item.metadata ?? {};
  const mt = mediaType(item.mediatype);
  // Owner controls (archive.org's Edit / Manage / History under the item glyph): shown only to the
  // signed-in user who created the item. One indexed lookup, skipped entirely for anonymous viewers;
  // the pages themselves re-check ownership, so this only decides whether to draw the links.
  // Staff get the same three links on anyone's item. `isOwner` stays "created it": it decides who
  // sees locked and private files, which editing rights do not give.
  const editable = item.found ? await getEditableItem(sessionUserId, identifier) : null;
  const owned = editable?.own ? editable : null;
  const isOwner = Boolean(owned);
  const canEdit = Boolean(editable);
  const ownerOfPrivate = owned?.visibility === 'private';
  const staff = item.found && !owned && signedIn
    ? await staffAccess(identifier, sp.staff === '1')
    : { offer: false, granted: false };
  const toggles = getStatsToggles();

  // Passive view counter — SERVER-SIDE, fire-and-forget, only when views are enabled. Not awaited so
  // it never blocks the render; the engine dedups per visitor/24h and hashes the forwarded IP.
  if (toggles.views && item.found) {
    void recordView(identifier, await currentVisitor());
  }

  const title = first(md.title) || identifier;
  const creator = first(md.creator);
  const description = first(md.description);
  // One value may hold several topics (`BBC Click; tech show;`): archive.org shows each on its own.
  const subjects = subjectParts(values(md.subject));
  const collections = values(md.collection);
  // Per-file locks: a locked file is the owner's alone. For everyone else it is left out of the
  // viewer, the player and the download box here (the file browser lists it with a lock); the owner
  // keeps everything, with signed links the engine honours. The lock covers what was made from the
  // locked file too (its re-encoded copies, still frames, a thumbnail of it).
  const lockedNames = lockedFilesOf(md, item.files ?? []);
  const files = (item.files ?? []).filter((f) => isOwner || !lockedNames.has(f.name));
  const isCollection = item.mediatype === 'collection';
  // "In collections" names each collection by its TITLE (archive.org: "CD-ROM Images", not
  // `cdromimages`). Read anonymously, in parallel, for the first few; anything that cannot be read
  // (private, missing, API hiccup) simply falls back to its identifier.
  const collectionTitles = new Map<string, string>();
  // Collections this archive does not hold (an item copied from archive.org names its collections
  // there): they get the plain collection glyph, not a picture request that can only fail.
  const absentCollections = new Set<string>();
  // A copy from archive.org that is still arriving, or stopped short: say so rather than look whole.
  const unfinishedCopy = importNotice(await importStateOf(identifier));
  await Promise.all(
    collections.slice(0, 12).map(async (c) => {
      try {
        const col = await fetchItem(c);
        const t = first(col.metadata?.title);
        if (col.found && t) collectionTitles.set(c, t);
        if (!col.found) absentCollections.add(c);
      } catch {
        /* keep the identifier */
      }
    }),
  );

  // Login-gated downloads (archive.org's `access-restricted-item`): a PUBLIC item — listed, its
  // /details page renders — whose FILE BYTES require a signed-in viewer. The session loaded at the
  // top is reused here and by favorites/reviews below. `locked` = restricted AND not signed in: the
  // preview, player and download links are replaced by a "log in to download" wall, and the ITEMS
  // engine independently refuses the bytes (it is the real enforcement; this UI is the courtesy).
  const restricted = !isCollection && isItemRestricted(md);
  const reviewsOn = reviewsEnabled();
  const locked = restricted && !signedIn;
  const loginHref = `/login?next=${encodeURIComponent(`/details/${identifier}`)}`;
  // A signed token is minted only for a signed-in viewer of a restricted item; unrestricted items get
  // plain URLs (undefined token).
  const fileToken = (name: string): string | undefined =>
    tokenForFile(identifier, name, {
      locked: lockedNames,
      isOwner,
      restricted,
      signedIn,
      ownerOfPrivate,
      staffGranted: staff.granted,
    });

  // Inline media viewer (image/audio/video/pdf). See lib/preview. A locked item shows the wall.
  // An item filed as audio that mostly holds videos is shown with the video player, as on
  // archive.org (see audioItemPlaysAsVideo).
  const pickedAudio =
    item.mediatype === 'audio'
      ? pickAudioTracks(files, audioPlayPreference(), Boolean(md['x-archive-source']?.length), audioTrackNames())
      : [];
  const audioAsVideo =
    item.mediatype === 'audio' && audioItemPlaysAsVideo(pickedAudio.length, pickVideoTracks(files).length);
  const preview = pickPreview(audioAsVideo ? 'movies' : item.mediatype, files);
  // image/audio/video render straight from the download origin (attachment there doesn't block
  // subresource loads). A pdf is DIFFERENT: forced attachment (D29) would download it, so the
  // PdfViewer fetches it SAME-ORIGIN from the /serve proxy (relative path — never downloadUrl).
  const previewSrc =
    preview && preview.kind !== 'pdf' && !locked
      ? downloadUrl(identifier, preview.file.name, fileToken(preview.file.name))
      : '';
  const serveAddress = (name: string): string =>
    `/serve/${encodeURIComponent(identifier)}/${name.split('/').map(encodeURIComponent).join('/')}`;
  const serveUrl = preview?.kind === 'pdf' && !locked ? serveAddress(preview.file.name) : '';
  // The searchable copy that goes with a scanned book: the reader shows the uploaded PDF's pages
  // and takes the words from this one (see pickPdf).
  const pdfText = preview?.kind === 'pdf' && !locked ? pickPdfText(files, preview.file) : null;
  const serveTextUrl = pdfText ? serveAddress(pdfText.name) : undefined;

  // Audio items get a playlist player instead of a lone <audio> tag (archive.org-style). Tracks
  // are built server-side so the download-origin src is resolved here; the player is a client cmp.
  const audioTracks =
    !audioAsVideo && !locked
      ? pickedAudio.map((t) => ({
          label: t.label,
          src: downloadUrl(identifier, t.name, fileToken(t.name)),
          length: t.length,
          artist: t.artist,
          waveform: t.waveform ? downloadUrl(identifier, t.waveform, fileToken(t.waveform)) : undefined,
        }))
      : [];
  const showPlayer = audioTracks.length > 0;

  // Every picture the item holds. An image preview shows them all in the theater carousel (one image
  // = a plain centred picture; several = arrows + "1 / N"); an audio item uses the first as the
  // player's cover art (never the waveform and spectrogram pictures made of its tracks).
  // Download-origin URLs, token-signed for a restricted item like any other file.
  const itemImages = locked
    ? []
    : (showPlayer ? pickAudioCovers(files, waveformPictures(files)) : pickImages(files)).map((f) => ({
        name: f.name,
        src: downloadUrl(identifier, f.name, fileToken(f.name)),
      }));

  // Which body the theater renders: the login wall (locked), an audio player, an inline preview, the
  // archive.org-style "no preview available" message block (has files but none previewable), or a calm
  // placeholder for an item with no files at all. Keeps the single "Show all files" pointer honest.
  const mode = theaterMode(showPlayer, Boolean(preview && !locked), files.length);

  // "Uploaded by {uploader} on {date}" line (archive.org). Prefer the top-level uploader (the item's
  // recorded creator) so we can link to their profile; fall back to the stamped `uploader` metadata
  // string for imported items with no creator. Date rule (STANDING USER RULE): render YYYY-MM-DD.
  // archive.org's own `uploader` field is an email address: it is never printed.
  const uploaderName = item.uploader?.name || printableUploader(first(md.uploader));
  const uploaderHandle =
    item.uploader?.username ?? (item.uploader && item.found ? await uploaderHandleFor(identifier) : null);
  const uploadedDate =
    dateOnly(first(md.addeddate)) || dateOnly(first(md.publicdate)) || isoDateUTC(item.created);

  // Sum the per-file byte sizes (JSON decimal strings, CONTRACT §1) as BigInt so a many-large-file
  // item never loses precision or overflows during accumulation past 2^53 (REINSPECT-05); fold to a
  // Number only for the banded human-readable label.
  const totalBytes = files.reduce((sum, f) => {
    const s = f.size;
    return s && /^\d+$/.test(s.trim()) ? sum + BigInt(s.trim()) : sum;
  }, 0n);
  const itemSize = formatSize(Number(totalBytes));

  // Files for the "Download options" box (archive.org-style, format-grouped + expandable). The
  // download-origin URL and the human size are resolved HERE (server-side) so the client component
  // stays free of the env-derived origins; the grouping itself happens in that component.
  const downloadFiles: DownloadFile[] = files.map((f) => ({
    name: f.name,
    format: f.format,
    href: downloadUrl(identifier, f.name, fileToken(f.name)),
    sizeLabel: formatSize(Number(f.size) || 0),
  }));

  // The book reader's own Download panel: the book as a file, not every file of the item.
  const readerFiles =
    preview?.kind === 'pdf' && !locked
      ? readerDownloads(files, preview.file).map((d) => ({
          name: d.file.name,
          label: d.label,
          note: d.note,
          href: downloadUrl(identifier, d.file.name, fileToken(d.file.name)),
          sizeLabel: formatSize(Number(d.file.size) || 0),
        }))
      : [];

  // Count of ORIGINAL files — the "Download all as ZIP" pointer only makes sense when the item has
  // at least one original (the /compress endpoint zips originals and 404s on zero). A missing source
  // counts as original (defensive; the engine always sets it).
  const originalCount = files.filter((f) => f.source !== 'derivative').length;

  // ZIP download is operator-gated (IA_ENABLE_ZIP_DOWNLOAD, default OFF). Offer the /compress link
  // only when it is enabled AND the item has at least one original to zip — and, for a restricted
  // item, never to a locked (anonymous) viewer; a signed-in viewer gets a ZIP-scoped token so the
  // compress route can enforce the same gate as a single file.
  const zipHref =
    zipDownloadEnabled() && originalCount > 0 && !locked
      ? compressUrl(
          identifier,
          restricted && signedIn ? (mintCompressToken(identifier) ?? undefined) : undefined,
        )
      : undefined;

  // Provenance: imported items carry x-archive-source; otherwise fall back to the added date.
  const importedFrom = first(md['x-archive-source']);
  const addedDate = dateOnly(first(md.publicdate));

  const secondaryRows = Object.entries(md).filter(([k]) => !CONSUMED_KEYS.has(k));

  // Session (for favorites/reviews/restricted) was loaded once above; reuse it here.
  const favUserId = toggles.favorites ? sessionUserId : undefined;
  const favState =
    toggles.favorites && favUserId && item.found
      ? await getFavoriteState(favUserId, identifier)
      : null;

  // Lists (archive.org "Add to list") — operator-gated, independent of the favorites toggle. The
  // signed-in viewer's lists + whether THIS item is already in each are computed HERE (server-side,
  // scoped to their session userId) so the client button never learns of another user's lists; the
  // write route re-checks ownership on every mutation regardless. A signed-out viewer gets an empty
  // set and the button degrades to a login prompt.
  const listsOn = listsEnabled();
  const listMembership =
    listsOn && sessionUserId && item.found
      ? await getListMembershipForItem(sessionUserId, identifier)
      : [];

  // Review summary + list + the viewer's own review (for the edit form), loaded together.
  const showReviews = reviewsOn && item.found && !isCollection;
  const [reviewSummary, reviewList, ownReview] = showReviews
    ? await Promise.all([
        getReviewSummary(identifier),
        listReviews(identifier, sessionUserId ?? null),
        sessionUserId ? getUserReview(sessionUserId, identifier) : Promise.resolve(null),
      ])
    : [{ count: 0, average: 0 }, [], null];

  // Engagement stats shown in the sidebar (archive.org leads with Views + Favorites), each gated.
  const statItems: { key: string; label: string; value: number; icon: 'views' | 'favorites' | 'downloads' }[] = [];
  if (toggles.views) statItems.push({ key: 'views', label: 'Views', value: item.views ?? 0, icon: 'views' });
  if (toggles.favorites)
    statItems.push({ key: 'favorites', label: 'Favorites', value: item.favorites ?? 0, icon: 'favorites' });
  if (toggles.downloads)
    statItems.push({ key: 'downloads', label: 'Downloads', value: item.downloads ?? 0, icon: 'downloads' });

  // Collection pages: the Items tab is a faceted browse over the collection's members (archive.org
  // parity — the same mediatype-rail + sort + view toggle as /search, scoped via `collection:{id}`;
  // sub-collections are members of mediatype `collection`, so they appear under the "Collections"
  // facet). The About tab carries metadata + aggregate stats. Non-collection items touch none of it.
  const activeTab = isCollection && sp.tab === 'about' ? 'about' : 'items';
  const collMediatype = isCollection ? sp.mediatype ?? '' : '';
  const collSort = isCollection ? sp.sort ?? '' : '';
  const collQuery = isCollection ? (sp.query ?? '').trim() : '';
  const collPage = Math.max(1, Math.floor(Number(sp.page)) || 1);
  const COLL_PAGE_SIZE = 50;
  const collBrowse =
    isCollection && activeTab === 'items'
      ? await fetchSearch(
          collQuery ? `collection:${identifier} AND ${collQuery}` : `collection:${identifier}`,
          collMediatype,
          collSort,
          { facets: true, valueFacets: true, start: (collPage - 1) * COLL_PAGE_SIZE },
        )
      : null;
  const collTotalPages = Math.max(1, Math.ceil((collBrowse?.numFound ?? 0) / COLL_PAGE_SIZE));
  // A page past the end (an old bookmark after items were removed) goes to the last real page
  // instead of showing an empty shelf.
  if (isCollection && collBrowse && !collBrowse.error && collPage > collTotalPages) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(sp)) if (typeof v === 'string' && v && k !== 'page') qs.set(k, v);
    if (collTotalPages > 1) qs.set('page', String(collTotalPages));
    const tail = qs.toString();
    redirect(`/details/${encodeURIComponent(identifier)}${tail ? `?${tail}` : ''}`);
  }
  const collMembers = (collBrowse?.docs ?? [])
    .filter((d) => d.identifier !== identifier)
    .map((d) => ({ ...d, thumbUrl: thumbnailUrl(d.identifier) }));
  const collectionStats =
    isCollection && activeTab === 'about' ? await fetchCollectionStats(identifier) : null;

  const publicdateStamp = first(md.publicdate);
  // The item's table, in alphabetical order of field as archive.org lists it (Addeddate, …,
  // Identifier, …): the identifier and the added date take their places among the rest.
  const itemRows: Array<[string, string | string[] | undefined]> = [
    ['identifier', undefined] as [string, undefined],
    ...(publicdateStamp ? [['addeddate', undefined] as [string, undefined]] : []),
    ...secondaryRows.filter(([k]) => k !== 'identifier' && k !== 'addeddate'),
  ].sort((x, y) => x[0].toLowerCase().localeCompare(y[0].toLowerCase(), 'en'));

  const statIcon = (kind: 'views' | 'favorites' | 'downloads') =>
    kind === 'views' ? <EyeIcon /> : kind === 'favorites' ? <StarIcon /> : <DownloadIcon />;

  return (
    <main className="content content-flush">
      <div className="container">
        {/* Theater — full width and dark. An audio item gets a playlist player; an item with a
            previewable file gets the inline image/audio/video viewer; an item that has files but
            none the browser can preview gets the archive.org-style "no preview available" message
            (whose Show-all-files button is the single pointer into the file browser); an item with
            no files at all gets a calm placeholder (no button into an empty browser). */}
        {/* A collection has nothing to play: archive.org shows no player band on one. */}
        {!isCollection && (
        <div
          className="theater"
          data-mode={
            locked
              ? 'locked'
              : showPlayer
                ? 'player'
                : preview?.kind === 'pdf'
                  ? 'pdf'
                  : preview?.kind === 'image'
                    ? 'image'
                    : mode
          }
          data-empty={!locked && (mode === 'player' || mode === 'preview') ? undefined : 'true'}
        >
          {locked ? (
            <div className="theater-nopreview theater-locked">
              <User size={56} fill="currentColor" strokeWidth={0} aria-hidden />
              <h2 className="nopreview-head login-wall-head">
                You must log in to view this content
              </h2>
              <Link className="login-wall-btn" href={loginHref}>
                Log in
              </Link>
              {isOpenRegistration() && (
                <p className="nopreview-line login-wall-signup">
                  Don&rsquo;t have an account? <Link href="/signup">Sign up for free!</Link>
                </p>
              )}
            </div>
          ) : showPlayer ? (
            <div className="item-viewer" data-kind="audio">
              <AudioTheater
                tracks={audioTracks}
                covers={itemImages}
                title={title}
                initialWebamp={sp.webamp !== undefined}
              />
            </div>
          ) : preview?.kind === 'pdf' ? (
            <div className="item-viewer" data-kind="pdf">
              <PdfViewer src={serveUrl} textSrc={serveTextUrl} title={title} files={readerFiles} />
            </div>
          ) : preview ? (
            <div className="item-viewer" data-kind={preview.kind}>
              {preview.kind === 'image' && <ImageCarousel
                  images={itemImages}
                  title={title}
                  identifier={identifier}
                  {...(sp.file ? { initialName: sp.file } : {})}
                />}
              {preview.kind === 'audio' && (
                <audio controls preload="none" src={previewSrc}>
                  Your browser does not support audio playback.
                </audio>
              )}
              {preview.kind === 'video' &&
                (() => {
                  // One row per original video, its re-encoded copies offered as alternative
                  // sources; addresses (and any signed token) are resolved here, server side.
                  const videoTracks = pickVideoTracks(files);
                  return (
                    <VideoTheater
                      tracks={resolveVideoTracks(videoTracks, (name) =>
                        downloadUrl(identifier, name, fileToken(name)),
                      )}
                      initial={selectVideoTrack(videoTracks, sp.file)}
                    />
                  );
                })()}
            </div>
          ) : mode === 'no-preview' ? (
            <div className="theater-nopreview">
              <h2 className="nopreview-head">There is no preview available for this item</h2>
              <p className="nopreview-line">
                This item does not appear to have any files that can be previewed in the browser.
                Download the files to use them on your computer.
              </p>
              <Link
                className="nopreview-btn"
                href={`/download/${encodeURIComponent(identifier)}`}
              >
                Show all <span aria-hidden>→</span>
              </Link>
            </div>
          ) : (
            <div className="theater-cover" style={{ color: mt.color }}>
              <ColumnsLogo style={{ width: 96, height: 96 }} />
              <p className="theater-empty-note">No files yet</p>
            </div>
          )}
        </div>
        )}

        {isCollection && <div className="collection-top-gap" />}
        <div className="details-grid">
          <section className="details-main">
            {/* Header: glyph + title + byline, with a right-aligned action row. */}
            <div className="item-header">
              <div className="item-glyph-col">
                <span className="item-glyph" title={mt.label} style={{ color: mt.color }}>
                  <mt.Icon size={30} />
                </span>
                {canEdit && (
                  <nav className="owner-controls" aria-label="Manage this item">
                    <Link href={`/edit/${encodeURIComponent(identifier)}`}>
                      <Pencil size={12} aria-hidden /> Edit
                    </Link>
                    <Link href={`/manage/${encodeURIComponent(identifier)}`}>
                      <Settings size={12} aria-hidden /> Manage
                    </Link>
                    <Link href={`/history/${encodeURIComponent(identifier)}`}>
                      <History size={12} aria-hidden /> History
                    </Link>
                  </nav>
                )}
              </div>
              <div className="item-headings">
                <h1>{title}</h1>
                {creator && (
                  <div className="byline">
                    by{' '}
                    <Link href={fieldSearchHref('creator', creator)}>{creator}</Link>
                  </div>
                )}
              </div>
            </div>

            <StaffAccessNotice
              access={staff}
              href={`/details/${encodeURIComponent(identifier)}?staff=1`}
            />
            {unfinishedCopy && <p className="notice">{unfinishedCopy}</p>}
            {!item.found && (
              <p className="notice">
                {item.error
                  ? loadProblem(item.error, 'This item')
                  : 'There is no item at this address.'}
              </p>
            )}

            {isCollection ? (
              <>
                {/* Collection tabs — Items (members grid) + About (metadata + aggregate stats). */}
                <nav className="detail-tabs" aria-label="Collection sections">
                  <Link
                    href={`/details/${encodeURIComponent(identifier)}`}
                    className={activeTab === 'items' ? 'active' : ''}
                  >
                    Items
                  </Link>
                  <Link
                    href={`/details/${encodeURIComponent(identifier)}?tab=about`}
                    className={activeTab === 'about' ? 'active' : ''}
                  >
                    About
                  </Link>
                </nav>

                {activeTab === 'about' ? (
                  <div className="collection-about">
                    {collectionStats && (
                      <dl className="primary-meta">
                        <div className="pm-row">
                          <dt>Storage size</dt>
                          <dd>
                            {formatStorageSize(collectionStats.storage_size)} (in{' '}
                            {collectionStats.file_count.toLocaleString('en-US')}{' '}
                            {collectionStats.file_count === 1 ? 'file' : 'files'})
                          </dd>
                        </div>
                        <div className="pm-row">
                          <dt>Items</dt>
                          <dd>{collectionStats.item_count.toLocaleString('en-US')}</dd>
                        </div>
                      </dl>
                    )}
                    {description && <ItemDescription text={description} />}
                    <table className="meta-table" aria-label="Collection metadata">
                      <tbody>
                        <tr>
                          <th>Identifier</th>
                          <td>
                            <code>{identifier}</code>
                          </td>
                        </tr>
                        {publicdateStamp && (
                          <tr>
                            <th>Addeddate</th>
                            <td>{publicdateStamp}</td>
                          </tr>
                        )}
                        {secondaryRows.map(([k, v]) => (
                          <tr key={k}>
                            <th>{humanize(k)}</th>
                            <td>{(k === 'language' ? values(v).map(languageName) : values(v)).join('; ')}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <>
                    {description && <ItemDescription text={description} />}

                    {/* archive.org's "Search this collection": a plain form back to this page. */}
                    <form
                      className="collection-search"
                      action={`/details/${encodeURIComponent(identifier)}`}
                      method="get"
                      role="search"
                    >
                      <input
                        key={collQuery}
                        type="search"
                        name="query"
                        defaultValue={collQuery}
                        placeholder="Search"
                        aria-label="Search this collection"
                      />
                      {collMediatype && <input type="hidden" name="mediatype" value={collMediatype} />}
                      {collSort && <input type="hidden" name="sort" value={collSort} />}
                      <button type="submit">Search this collection</button>
                    </form>

                    <div className="profile-results">
                      <FacetRail
                        facets={collBrowse?.facets ?? []}
                        valueFacets={
                          // The collection itself is implied here, so it is not offered as a filter.
                          collBrowse?.valueFacets
                            ? {
                                ...collBrowse.valueFacets,
                                collection: (collBrowse.valueFacets.collection ?? []).filter(
                                  (c) => c.value !== identifier,
                                ),
                              }
                            : undefined
                        }
                        mediatype={collMediatype}
                        numFound={collBrowse?.numFound ?? 0}
                        query={collQuery}
                        sort={collSort}
                        basePath={`/details/${encodeURIComponent(identifier)}`}
                      />
                      <SearchResultsView
                        items={collMembers}
                        query={collQuery}
                        mediatype={collMediatype}
                        sort={collSort}
                        basePath={`/details/${encodeURIComponent(identifier)}`}
                        emptyNote={
                          collQuery || collMediatype
                            ? 'Nothing in this collection matches.'
                            : 'No public items in this collection yet.'
                        }
                      />
                    </div>
                    <Pager
                      page={collPage}
                      totalPages={collTotalPages}
                      basePath={`/details/${encodeURIComponent(identifier)}`}
                      query={collQuery}
                      mediatype={collMediatype}
                      sort={collSort}
                    />
                  </>
                )}
              </>
            ) : (
              <>
                {/* Primary metadata — publication date, topics, item size. */}
                <dl className="primary-meta">
                  {first(md.date) && (
                    <div className="pm-row">
                      <dt>Publication date</dt>
                      <dd>
                        <Link href={`/search?query=${encodeURIComponent(first(md.date))}`}>
                          {first(md.date)}
                        </Link>
                      </dd>
                    </div>
                  )}
                  {subjects.length > 0 && (
                    <div className="pm-row">
                      <dt>Topics</dt>
                      <dd className="tag-row">
                        {subjects.map((s) => (
                          <Link key={s} className="tag-link" href={fieldSearchHref('subject', s)}>
                            {s}
                          </Link>
                        ))}
                      </dd>
                    </div>
                  )}
                  {itemSize && (
                    <div className="pm-row">
                      <dt>Item Size</dt>
                      <dd>{itemSize}</dd>
                    </div>
                  )}
                </dl>

                {description && <ItemDescription text={description} />}

                {/* Secondary metadata — identifier, added date, and any remaining fields. */}
                <table className="meta-table" aria-label="Metadata">
                  <tbody>
                    {itemRows.map(([k, v]) =>
                      k === 'identifier' ? (
                        <tr key={k}>
                          <th>Identifier</th>
                          <td>
                            <code>{identifier}</code>
                          </td>
                        </tr>
                      ) : k === 'addeddate' ? (
                        <tr key={k}>
                          <th>Addeddate</th>
                          <td>{publicdateStamp}</td>
                        </tr>
                      ) : k === 'licenseurl' ? (
                        // The licence by NAME, linked to its deed — not a bare URL. Only http(s)
                        // values become links; anything else is shown as plain text.
                        <tr key={k}>
                          <th>License</th>
                          <td>
                            {values(v).map((url, i) => (
                              <span key={url}>
                                {i > 0 && '; '}
                                {isHttpUrl(url) ? (
                                  <a href={url.trim()} rel="license noopener noreferrer" target="_blank">
                                    {licenseLabel(url) ?? url}
                                  </a>
                                ) : (
                                  url
                                )}
                              </span>
                            ))}
                          </td>
                        </tr>
                      ) : (
                        <tr key={k}>
                          <th>{humanize(k)}</th>
                          <td>{(k === 'language' ? values(v).map(languageName) : values(v)).join('; ')}</td>
                        </tr>
                      ),
                    )}
                  </tbody>
                </table>

                {/* Reviews — rendered only when the operator enabled IA_ENABLE_REVIEWS. */}
                {reviewsOn && (
                  <ReviewsSection
                    identifier={identifier}
                    summary={reviewSummary}
                    reviews={reviewList}
                    signedIn={Boolean(sessionUserId)}
                    ownReview={ownReview}
                  />
                )}
              </>
            )}

            {/* The full file list lives on the browsable /download/{id} page — the single pointer
                is the sidebar "Download options" box (or the no-preview theater button), not inline
                here. */}
          </section>

          {/* Right sidebar — stacked info boxes, populated only from data we actually have. */}
          <aside className="details-side">
            {/* Item actions (archive.org puts these by the title; here they lead the sidebar). */}
            <div className="side-box item-actions-box">
              <div className="item-actions">
                {/* Add to list — archive.org puts this FIRST in the action cluster. Operator-gated
                    (IA_ENABLE_LISTS); the button renders for signed-in AND signed-out viewers (the
                    latter degrades to a login prompt), so it is hidden only when lists are off. */}
                {listsOn && (
                  <AddToListButton
                    identifier={identifier}
                    signedIn={signedIn}
                    initialLists={listMembership}
                  />
                )}
                {/* Favorite — only when the operator enabled favorites. Signed-in users get the live
                    star button; signed-out users get a prompt to log in. Hidden entirely when off. */}
                {toggles.favorites &&
                  (favState ? (
                    <FavoriteButton
                      identifier={identifier}
                      initialFavorited={favState.favorited}
                      initialFavorites={favState.favorites}
                    />
                  ) : favUserId ? null : (
                    <Link
                      className="item-action"
                      href={`/login?next=${encodeURIComponent(`/details/${identifier}`)}`}
                      title="Log in to favorite this item"
                    >
                      <StarIcon size={18} aria-hidden />
                      <span>Favorite</span>
                    </Link>
                  ))}
                <ShareButton />
                <FlagButton identifier={identifier} />
              </div>
            </div>

            {statItems.length > 0 && (
              <div className="side-box">
                <ul className="stat-list">
                  {statItems.map((s) => (
                    <li key={s.key} className="stat-row">
                      <span className="stat-ico" aria-hidden>
                        {statIcon(s.icon)}
                      </span>
                      <strong>{s.value.toLocaleString('en-US')}</strong>
                      <span className="stat-label">{s.label}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {files.length > 0 &&
              (locked ? (
                <Link className="login-view-btn" href={loginHref}>
                  Log in to view this item
                </Link>
              ) : (
                <DownloadOptions
                  files={downloadFiles}
                  totalFiles={files.length}
                  originalFiles={originalCount}
                  browseHref={`/download/${encodeURIComponent(identifier)}`}
                  zipHref={zipHref}
                  playlistHref={showPlayer ? `/playlist/${encodeURIComponent(identifier)}` : undefined}
                />
              ))}

            {collections.length > 0 && (
              <div className="side-box">
                <h4>In collections</h4>
                <ul className="collection-list">
                  {collections.map((c) => (
                    <li key={c}>
                      <Link href={`/details/${encodeURIComponent(c)}`}>
                        {collectionTitles.get(c) ?? collectionName(c)}
                      </Link>
                      <CollectionIcon src={absentCollections.has(c) ? undefined : thumbnailUrl(c)} />
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Provenance — archive.org renders the uploader as the LAST sidebar box ("Uploaded by
                {user} on {date}"). When there is no recorded uploader we keep the honest import/added
                fallback so the box always says something true. */}
            <div className="side-box">
              <h4>Added to this archive</h4>
              {uploaderName ? (
                <p className="prov-line prov-uploaded">
                  <span className="prov-label">Uploaded by</span>
                  {uploaderHandle ? (
                    <Link className="uploader" href={`/details/@${uploaderHandle}`}>
                      {uploaderName}
                    </Link>
                  ) : (
                    <span className="uploader">{uploaderName}</span>
                  )}
                  {uploadedDate && <span className="prov-date">on {uploadedDate}</span>}
                </p>
              ) : importedFrom ? (
                <p className="prov-line">Imported from {importedFrom}</p>
              ) : addedDate ? (
                <p className="prov-line">Added {addedDate}</p>
              ) : (
                // No recorded owner (its account is gone, or it predates ownership): archive.org
                // keeps such items up without an uploader; only staff can change them here.
                <p className="prov-line prov-uploaded">
                  <span className="prov-label">Uploaded by</span>
                  <span className="uploader">unknown</span>
                </p>
              )}
            </div>
          </aside>
        </div>
      </div>
    </main>
  );
}
