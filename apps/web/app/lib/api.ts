import { itemsFetch } from './items-fetch';
/** Server-side clients for the engine HTTP APIs. These run in the Next server (same
 *  host as the engines in dev), so they call the engines directly — never from the
 *  browser. Base URLs come from the environment; sensible localhost defaults in dev. */

const WEB_BASE = process.env.IA_WEB_BASE_URL ?? 'http://127.0.0.1:8081';
const ITEMS_BASE = process.env.IA_API_BASE_URL ?? 'http://127.0.0.1:8080';

/** BROWSER-facing base for file downloads. Unlike the bases above (server-side only), this is
 *  embedded in links the browser follows, so it must be a host the browser can reach — the
 *  isolated DOWNLOAD_ORIGIN in production (CONTRACT §5), the ITEMS API origin in single-host dev. */
const DOWNLOAD_PUBLIC_BASE = (
  process.env.IA_DOWNLOAD_PUBLIC_URL ?? 'http://localhost:8080'
).replace(/\/$/, '');

/** BROWSER-facing base for the ITEMS engine's public services (thumbnails etc.). Distinct from
 *  ITEMS_BASE (server-side only); co-located on the ITEMS origin in single-host dev. */
const API_PUBLIC_BASE = (process.env.IA_API_PUBLIC_URL ?? 'http://localhost:8080').replace(
  /\/$/,
  '',
);

/** BROWSER-facing base for the REPLAY origin — the pywb process that serves rewritten/framed
 *  archived content (`mp_` etc.). This is embedded as the replay `<iframe src>`, so it must be a
 *  host the VIEWER's browser can reach. In production it is the ISOLATED replay registrable domain
 *  (CONTRACT §5 three-origin split, a different site from the app and download origins); in single-
 *  host dev it is the local pywb process (allowed single-origin dev profile — the strict distinct-
 *  site rule is enforced only in public mode). */
const REPLAY_PUBLIC_BASE = (process.env.IA_REPLAY_BASE_URL ?? 'http://127.0.0.1:8090').replace(
  /\/+$/,
  '',
);

/** Browser-reachable base URL of the REPLAY origin (no trailing slash). */
export function replayBaseUrl(): string {
  return REPLAY_PUBLIC_BASE;
}

/** The pywb rewritten-replay (`mp_`) URL for a capture, on the REPLAY origin: the document our
 *  branded frame shell embeds in a sandboxed iframe. `original` keeps its scheme (pywb's replay
 *  path is `/{coll}/{ts}{mod}/{original-url}`). */
export function replayFrameSrc(ts14: string, original: string, asSent = false): string {
  // `sent`: the replay collection where a redirect that also sent a page shows that page
  return `${REPLAY_PUBLIC_BASE}/${asSent ? 'sent' : 'web'}/${ts14}mp_/${original}`;
}

/** Browser-facing thumbnail URL for an item (archive.org `/services/img/{id}`): the service
 *  resolves the item's representative image and redirects to its bytes. A non-image or
 *  thumbnail-less item 404s, so only reference this where a fallback renders. */
export function thumbnailUrl(identifier: string): string {
  return `${API_PUBLIC_BASE}/services/img/${encodeURIComponent(identifier)}`;
}

/**
 * Browser-facing URL for an item file, served from the download origin (forced attachment).
 *
 * Encoding ported from archive.org's own `@internetarchive/elements` `downloadUrl` util
 * (AGPL-3.0, same license): each path segment is encoded on its own so `/` between subfolders
 * survives, empty segments are dropped (no `//`) except a trailing one (a folder keeps its
 * slash), and an empty filename returns the item's download directory. File names are user
 * supplied and may contain `#`, `?`, `%`, spaces, and non-Latin characters.
 */
export function downloadUrl(identifier: string, filename = '', token?: string): string {
  const path = filename
    .split('/')
    .filter((segment, index, all) => segment !== '' || index === all.length - 1)
    .map(encodeURIComponent)
    .join('/');
  const item = `${DOWNLOAD_PUBLIC_BASE}/download/${encodeURIComponent(identifier)}`;
  const url = path ? `${item}/${path}` : item;
  // A signed token (access-restricted items) rides as a query param — filenames are path-encoded,
  // so this never collides with the file path.
  return token ? `${url}?token=${encodeURIComponent(token)}` : url;
}

/** Whether visitors are offered a capture as the original file (`IA_CAPTURE_EXPORT`, on unless off). */
export function captureExportEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return !['off', 'false', '0', 'no'].includes((env.IA_CAPTURE_EXPORT ?? '').trim().toLowerCase());
}

/**
 * Browser-facing address of one capture as the original file, exactly as it was stored (no
 * rewriting). Always on the download address — never the app's or the framed replay's — where it
 * is sent as a download and cannot run in the visitor's session. '' when export is switched off.
 */
export function captureExportUrl(timestamp: string, original: string, mod: 'id_' | 'wacz_' | 'zip_' = 'id_'): string {
  if (!captureExportEnabled() || !/^\d{14}$/.test(timestamp)) return '';
  return `${DOWNLOAD_PUBLIC_BASE}/web/${timestamp}${mod}/${original}`;
}

/**
 * The same file address for the web app's OWN use: straight to the items service on the internal
 * network instead of out through the public address and back. Never give this to a browser.
 */
export function internalDownloadUrl(identifier: string, filename = '', token?: string): string {
  return ITEMS_BASE.replace(/\/$/, '') + downloadUrl(identifier, filename, token).slice(DOWNLOAD_PUBLIC_BASE.length);
}

/**
 * Browser-facing URL for the item's "download all as ZIP" endpoint (archive.org `/compress/{id}`),
 * served from the same download origin as the raw file bytes (CONTRACT §5). The ITEMS engine streams
 * a ZIP of the item's ORIGINAL files; a private/absent/zero-original item 404s, so only reference
 * this where the item has at least one original file.
 */
export function compressUrl(identifier: string, token?: string): string {
  const url = `${DOWNLOAD_PUBLIC_BASE}/compress/${encodeURIComponent(identifier)}`;
  return token ? `${url}?token=${encodeURIComponent(token)}` : url;
}

function encodePath(filename: string): string {
  return filename
    .split('/')
    .filter((segment) => segment !== '')
    .map(encodeURIComponent)
    .join('/');
}

/**
 * Browser-facing URL for one file INSIDE a stored ZIP ("View Contents"), served from the download
 * origin. `token` is the same signed token a download of the ZIP itself would carry.
 */
export function archiveMemberUrl(
  identifier: string,
  archive: string,
  member: string,
  token?: string,
): string {
  // archive.org's form: the member's path follows the ZIP's own download address.
  const url = `${DOWNLOAD_PUBLIC_BASE}/download/${encodeURIComponent(identifier)}/${encodePath(archive)}/${encodePath(member)}`;
  return token ? `${url}?token=${encodeURIComponent(token)}` : url;
}

export interface ArchiveEntry {
  name: string;
  size: number;
  modified: string | null;
  directory: boolean;
  readable: boolean;
}

export interface ArchiveListing {
  ok: boolean;
  /** HTTP status from the engine when not ok (403 sign-in/locked, 404, 422 damaged…). */
  status: number;
  error?: string;
  total: number;
  truncated: boolean;
  entries: ArchiveEntry[];
}

/** Server-side: what is inside a stored ZIP. The engine applies the download gate to the ZIP. */
export async function fetchArchiveListing(
  identifier: string,
  archive: string,
  token?: string,
  /** The viewer's OWN credential (see {@link ownerAuthHeader}); used for their private items. */
  authorization?: string,
): Promise<ArchiveListing> {
  const empty = { total: 0, truncated: false, entries: [] as ArchiveEntry[] };
  const q = token ? `?token=${encodeURIComponent(token)}` : '';
  try {
    const res = await itemsFetch(
      `${ITEMS_BASE}/view_archive/${encodeURIComponent(identifier)}/${encodePath(archive)}${q}`,
      {
        cache: 'no-store',
        signal: AbortSignal.timeout(20_000),
        ...(authorization ? { headers: { authorization } } : {}),
      },
    );
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return { ok: false, status: res.status, error: typeof data.error === 'string' ? data.error : undefined, ...empty };
    }
    return {
      ok: true,
      status: 200,
      total: Number(data.total ?? 0),
      truncated: data.truncated === true,
      entries: Array.isArray(data.entries) ? (data.entries as ArchiveEntry[]) : [],
    };
  } catch {
    return { ok: false, status: 502, ...empty };
  }
}

/**
 * The archive listing for a possibly-signed-in VIEWER: read anonymously first, and only when that
 * is "not found" retried with the viewer's OWN credential, so an owner (or admin/moderator) can
 * look inside an archive on their own private item. `asOwner` tells the page the listing came that
 * way — the files inside then cannot be opened from a browser link, which carries no credential.
 * SECURITY: only ever the caller's own keypair is presented; the engine still decides.
 */
export async function fetchArchiveListingForViewer(
  identifier: string,
  archive: string,
  token: string | undefined,
  viewerUserId: string | undefined,
): Promise<ArchiveListing & { asOwner: boolean }> {
  const anon = await fetchArchiveListing(identifier, archive, token);
  if (anon.ok || anon.status !== 404 || !viewerUserId) return { ...anon, asOwner: false };
  const authorization = await ownerAuthHeader(viewerUserId);
  if (!authorization) return { ...anon, asOwner: false };
  return { ...(await fetchArchiveListing(identifier, archive, token, authorization)), asOwner: true };
}

export interface CdxRow {
  urlkey: string;
  timestamp: string;
  original: string;
  mimetype: string;
  statuscode: string;
  digest: string;
  length: string;
  /** 16-char hex 64-bit content SimHash for the capture's payload (CONTRACT §4). A revisit carries
   *  the original capture's simhash; a non-text payload (image etc.) or an older index row is `'-'`.
   *  Powers the Changes compare grid's per-capture "variation" (Hamming distance). */
  simhash: string;
  /** SHA-256 of the captured content (hex), `'-'` when unknown. */
  sha256: string;
  /** How the capture got here: native | backfill | import_warc | import_har | import_dir. */
  source: string;
  /** Bytes of the content as sent, `'-'` when unknown. */
  size: string;
}

export interface CdxResult {
  rows: CdxRow[];
  error?: string;
}

/** Query the WEB engine CDX (CONTRACT §4). `url` passes through verbatim, so the IA
 *  shorthands work: `host/*` lists everything under a host, a bare URL is exact. */
export async function fetchCaptures(url: string): Promise<CdxResult> {
  // Request `simhash` alongside the default columns so the Changes compare grid can compute
  // per-capture content variation (Hamming distance). The other browse views (calendar / summary /
  // sitemap / urls) ignore the extra field, and parsing is header-indexed so column order is safe.
  const fl = 'urlkey,timestamp,original,mimetype,statuscode,digest,length,simhash,sha256,source,size';
  const endpoint =
    `${WEB_BASE}/cdx/search/cdx?url=${encodeURIComponent(url)}` +
    `&output=json&limit=1000&fl=${fl}`;
  try {
    const res = await fetch(endpoint, { cache: 'no-store' });
    if (!res.ok) return { rows: [], error: `WEB engine returned ${res.status}` };
    const data = (await res.json()) as unknown;
    if (!Array.isArray(data) || data.length === 0) return { rows: [] };
    const [header, ...body] = data as string[][];
    const at = (row: string[], key: string) => row[header.indexOf(key)] ?? '';
    const rows: CdxRow[] = body.map((r) => ({
      urlkey: at(r, 'urlkey'),
      timestamp: at(r, 'timestamp'),
      original: at(r, 'original'),
      mimetype: at(r, 'mimetype'),
      statuscode: at(r, 'statuscode'),
      digest: at(r, 'digest'),
      length: at(r, 'length'),
      // Default to '-' (the engine's "no simhash" sentinel) when the column is absent — an older
      // index projection that predates the simhash field, or a non-text payload.
      simhash: at(r, 'simhash') || '-',
      sha256: at(r, 'sha256') || '-',
      source: at(r, 'source') || '-',
      size: at(r, 'size') || '-',
    }));
    return { rows };
  } catch {
    return { rows: [], error: 'WEB engine unreachable' };
  }
}

/** One archived host matching a Wayback keyword search (WEB engine `/web/site-search`). */
export interface SiteSearchHit {
  host: string;
  captures: number;
  /** 14-digit timestamps of the first and last capture. */
  first: string;
  last: string;
  pages: number;
  images: number;
  audio: number;
  video: number;
}

/**
 * Wayback keyword search: hosts whose NAME contains `keyword` (archive.org's Wayback treats a
 * non-URL query as a search). Host names only — there is no full-text or title index.
 */
/** How many saved web pages visitors can see (the count under the home page's Web tile); null
 *  when the web archive does not answer. */
export async function fetchWebCaptureCount(): Promise<number | null> {
  try {
    const res = await fetch(`${WEB_BASE}/internal/capture-count`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return null;
    const n = ((await res.json()) as { captures?: unknown }).captures;
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

/** Whether this archive was asked to stop showing an address (so a miss can say so). */
export async function fetchIsExcluded(url: string): Promise<boolean> {
  return (await fetchExclusion(url)).excluded;
}

/** The same, with the sentence staff wrote for the public about it ('' when they wrote none). */
export async function fetchExclusion(url: string): Promise<{ excluded: boolean; note: string }> {
  try {
    const res = await fetch(`${WEB_BASE}/web/excluded?url=${encodeURIComponent(url)}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return { excluded: false, note: '' };
    const data = (await res.json()) as { excluded?: boolean; note?: unknown };
    return {
      excluded: data.excluded === true,
      note: typeof data.note === 'string' ? data.note.slice(0, 300) : '',
    };
  } catch {
    return { excluded: false, note: '' };
  }
}

export async function fetchSiteSearch(
  keyword: string,
): Promise<{ results: SiteSearchHit[]; error?: string }> {
  try {
    const res = await fetch(`${WEB_BASE}/web/site-search?q=${encodeURIComponent(keyword)}`, {
      cache: 'no-store',
    });
    if (!res.ok) return { results: [], error: `WEB engine returned ${res.status}` };
    const data = (await res.json()) as { results?: SiteSearchHit[] };
    return { results: Array.isArray(data.results) ? data.results : [] };
  } catch {
    return { results: [], error: 'WEB engine unreachable' };
  }
}

/** One collection holding captures of a URL (WEB engine `/web/collections-of`). */
export interface CollectionHit {
  collection: string;
  captures: number;
  first: string;
  last: string;
}

/** The public collections that hold captures of exactly `url` (the Wayback "Collections" tab). */
export async function fetchCollectionsOf(
  url: string,
): Promise<{ results: CollectionHit[]; error?: string }> {
  try {
    const res = await fetch(`${WEB_BASE}/web/collections-of?url=${encodeURIComponent(url)}`, {
      cache: 'no-store',
    });
    if (!res.ok) return { results: [], error: `WEB engine returned ${res.status}` };
    const data = (await res.json()) as { results?: CollectionHit[] };
    return { results: Array.isArray(data.results) ? data.results : [] };
  } catch {
    return { results: [], error: 'WEB engine unreachable' };
  }
}

/** One run of the server-computed text diff (WEB engine `/web/diff-text`). `op` mirrors
 *  archive.org's colour semantics: `delete` = words present in capture `a` but gone in `b`
 *  (rendered yellow), `insert` = words new in `b` (blue), `equal` = unchanged context. */
export interface DiffSegment {
  op: 'equal' | 'insert' | 'delete';
  text: string;
}

/** The resolved text diff between two captures of one URL. Mirrors the WEB engine's JSON, plus two
 *  transport-state flags the UI renders honestly: `notFound` (a capture isn't in the archive — the
 *  engine returned 404, no existence leak) and `error` (the engine was unreachable / errored). */
export interface DiffTextResult {
  url?: string;
  /** The capture actually resolved on each side (nearest to the requested timestamp). */
  a?: { timestamp: string; mimetype: string | null };
  b?: { timestamp: string; mimetype: string | null };
  /** False when either capture is non-text (image/font/…): the UI then shows the frames only. */
  textDiffAvailable: boolean;
  /** True when the text actually differs within the compared window. */
  changed: boolean;
  /** True when a capture's text exceeded the engine's token cap and the diff was clipped. */
  truncated: boolean;
  /** True when a capture's payload exceeded the engine's size budget: no diff computed (frames only). */
  tooLarge: boolean;
  segments: DiffSegment[];
  /** The engine returned 404 — a requested capture is private/unlisted/absent (indistinguishable). */
  notFound?: boolean;
  error?: string;
}

const EMPTY_DIFF: Omit<DiffTextResult, 'notFound' | 'error'> = {
  textDiffAvailable: false,
  changed: false,
  truncated: false,
  tooLarge: false,
  segments: [],
};

/**
 * Fetch the server-computed text diff between two captures of `url` from the WEB engine
 * (CONTRACT §4 CDX wire is untouched — this is a separate endpoint). SERVER-SIDE only, like
 * {@link fetchCaptures}: it hits the engine's internal base, never the browser. `a`/`b` are the
 * resolved capture timestamps (TS14). A 404 from the engine means a requested capture isn't visible
 * in the archive — surfaced as `notFound` (never as a thrown error), so the page can say so honestly.
 */
export async function fetchDiffText(url: string, a: string, b: string): Promise<DiffTextResult> {
  const endpoint =
    `${WEB_BASE}/web/diff-text?url=${encodeURIComponent(url)}` +
    `&a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`;
  try {
    const res = await fetch(endpoint, { cache: 'no-store' });
    if (res.status === 404) return { ...EMPTY_DIFF, notFound: true };
    if (!res.ok) return { ...EMPTY_DIFF, error: `WEB engine returned ${res.status}` };
    const data = (await res.json()) as Record<string, unknown>;
    const side = (v: unknown): { timestamp: string; mimetype: string | null } | undefined => {
      if (!v || typeof v !== 'object') return undefined;
      const o = v as Record<string, unknown>;
      return {
        timestamp: typeof o.timestamp === 'string' ? o.timestamp : '',
        mimetype: typeof o.mimetype === 'string' ? o.mimetype : null,
      };
    };
    const rawSegs = Array.isArray(data.segments) ? data.segments : [];
    const segments: DiffSegment[] = rawSegs.flatMap((s) => {
      const o = s as Record<string, unknown>;
      const op = o.op;
      if ((op === 'equal' || op === 'insert' || op === 'delete') && typeof o.text === 'string') {
        return [{ op, text: o.text }];
      }
      return [];
    });
    return {
      url: typeof data.url === 'string' ? data.url : url,
      a: side(data.a),
      b: side(data.b),
      textDiffAvailable: data.text_diff_available === true,
      changed: data.changed === true,
      truncated: data.truncated === true,
      tooLarge: data.too_large === true,
      segments,
    };
  } catch {
    return { ...EMPTY_DIFF, error: 'WEB engine unreachable' };
  }
}

/** One entry from an item's `/metadata` `files` array. `name` MAY contain `/` (subfolders —
 *  what the /download browser navigates). `source` distinguishes operator-uploaded `original`
 *  files from engine-produced `derivative` ones. The audio-derive fields (`length`, `title`,
 *  `track`) are forward-compatible: the engine does not emit them yet, so they are optional. */
export interface ItemFileEntry {
  name: string;
  source?: 'original' | 'derivative';
  format?: string;
  size?: string;
  md5?: string;
  sha1?: string;
  crc32?: string;
  mtime?: string;
  length?: string;
  title?: string;
  track?: string | number;
  /** For a made copy with recorded lineage: the file it was made from (archive.org's `original`). */
  original?: string;
  /** Who performs a track, as an imported file states it. */
  artist?: string;
  creator?: string;
}

/** Uploading user, surfaced top-level by `/metadata`. `username` is null for imported items with
 *  no recorded creator (then the "Uploaded by" line stays plain text). */
export interface ItemUploader {
  name: string;
  username: string | null;
}

export interface ItemMetadata {
  identifier: string;
  mediatype?: string;
  metadata?: Record<string, string | string[]>;
  /** Top-level `created` from `/metadata` (unix seconds = item.createdAt), when present. */
  created?: number;
  files?: ItemFileEntry[];
  /** Engagement counts (archive.org-style), surfaced top-level by `/metadata`. 0 when the
   *  corresponding operator stat toggle is off. Gated for display by the web's stats toggles. */
  views?: number;
  favorites?: number;
  downloads?: number;
  /** Uploading user `{ name, username }`, or null for an item with no recorded creator. */
  uploader?: ItemUploader | null;
  found: boolean;
  /**
   * The item is DARKENED (moderation HTTP 451): the ITEMS `/metadata` endpoint answered 451
   * (removed for legal reasons). The item EXISTS but its metadata/files are withheld, so `found` is
   * false and no content is present — the details/download pages render a "removed for legal
   * reasons" tombstone instead of the item. Distinct from a plain not-found/unreachable item.
   */
  darkened?: boolean;
  error?: string;
}

/** Coerce a JSON scalar to a string (numbers → their decimal form), else undefined. */
function str(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  return undefined;
}

/**
 * Fetch item metadata from the ITEMS engine (CONTRACT §6.3: GET /metadata/{id}).
 * Returns found:false for an empty body ({}) so the page renders its shell.
 *
 * `authorization` is an optional ias3 `LOW {accessKey}:{secret}` header. When omitted the read is
 * ANONYMOUS — the fast, cacheable path that serves public + unlisted items (never decrypts a
 * secret). When present it is the VIEWER'S OWN keypair (built by {@link fetchItemForViewer}); the
 * ITEMS engine then authorizes an owner (or admin/moderator) to read their own PRIVATE item. The
 * engine enforces ownership against the verified keypair regardless — the header only presents the
 * credential; it never overrides the engine's decision (a non-owner's keypair still yields `{}`).
 */
export async function fetchItem(
  identifier: string,
  authorization?: string,
): Promise<ItemMetadata> {
  try {
    const res = await itemsFetch(`${ITEMS_BASE}/metadata/${encodeURIComponent(identifier)}`, {
      cache: 'no-store',
      ...(authorization ? { headers: { authorization } } : {}),
    });
    // 451 Unavailable For Legal Reasons: the item is DARKENED (moderation). Surface it distinctly so
    // the page renders the legal tombstone — never the generic "couldn't load" notice, and never any
    // metadata/files (the engine withholds them).
    if (res.status === 451) return { identifier, found: false, darkened: true };
    if (!res.ok) return { identifier, found: false, error: `ITEMS engine returned ${res.status}` };
    const data = (await res.json()) as Record<string, unknown>;
    const md = (data.metadata ?? {}) as Record<string, string | string[]>;
    const rawFiles = Array.isArray(data.files) ? (data.files as Record<string, unknown>[]) : [];
    // Pass through every file field the engine sends (not just name/format/size/md5): the
    // /download browser needs mtime/source/size, and the audio player needs length/title/track.
    const files: ItemFileEntry[] = rawFiles.map((f) => ({
      name: String(f.name ?? ''),
      source: f.source === 'original' || f.source === 'derivative' ? f.source : undefined,
      format: str(f.format),
      size: str(f.size),
      md5: str(f.md5),
      sha1: str(f.sha1),
      crc32: str(f.crc32),
      mtime: str(f.mtime),
      length: str(f.length),
      title: str(f.title),
      track: typeof f.track === 'string' || typeof f.track === 'number' ? f.track : undefined,
      original: str(f.original),
    }));
    const found = Boolean(data.metadata || files.length);
    const rawUploader = data.uploader as { name?: unknown; username?: unknown } | null | undefined;
    const uploader: ItemUploader | null =
      rawUploader && typeof rawUploader.name === 'string'
        ? {
            name: rawUploader.name,
            username: typeof rawUploader.username === 'string' ? rawUploader.username : null,
          }
        : null;
    return {
      identifier,
      mediatype: typeof md.mediatype === 'string' ? md.mediatype : undefined,
      metadata: md,
      created: typeof data.created === 'number' ? data.created : undefined,
      files,
      views: typeof data.views === 'number' ? data.views : undefined,
      favorites: typeof data.favorites === 'number' ? data.favorites : undefined,
      downloads: typeof data.downloads === 'number' ? data.downloads : undefined,
      uploader,
      found,
    };
  } catch {
    return { identifier, found: false, error: 'ITEMS engine unreachable' };
  }
}

/**
 * Build the ias3 `LOW {accessKey}:{secret}` header for a user's OWN active keypair, or null when
 * they have no active key yet (an unverified account — the keypair is minted only on email-verify).
 *
 * SERVER ONLY, SECURITY-CRITICAL. The caller MUST pass the id of the AUTHENTICATED principal and
 * never an id taken from the request — only ever the signed-in viewer's own `userId`. The decrypted
 * secret is returned only inside the header string and is never logged. `@ia-foss/db` + the keypair
 * crypto are imported LAZILY so this module's pure helpers (`downloadUrl`, `formatStorageSize`, …)
 * stay importable by client components without pulling in Prisma / `@node-rs/argon2`.
 */
async function ownerAuthHeader(userId: string): Promise<string | null> {
  const [{ recoverActiveSecret }, { lowAuthHeader }] = await Promise.all([
    import('./keypair'),
    import('./ias3-upload'),
  ]);
  const creds = await recoverActiveSecret(userId);
  if (!creds) return null;
  return lowAuthHeader(creds.accessKey, creds.secret);
}

/**
 * Item metadata for a possibly-signed-in VIEWER — the owner-aware read used by /details and the
 * /download browser so a signed-in OWNER (or admin/moderator) sees their OWN private item instead
 * of the anonymous "not found".
 *
 * Mechanism (retry-with-owner-auth — keeps the common public/unlisted path anonymous and free of
 * any secret decrypt):
 *   1. Read ANONYMOUSLY first. Public + unlisted items resolve here (`found`), and a PUBLIC/unlisted
 *      darkened item surfaces its 451 tombstone here (`darkened`) — neither needs the keypair.
 *   2. Only when that anonymous read came back as a bare not-found (`{}` — no `found`, no `darkened`,
 *      no transport error) AND a user is signed in do we retry ONCE with the viewer's OWN keypair.
 *      A private item the viewer owns then serializes; a PRIVATE darkened item the viewer owns
 *      returns 451 (→ `darkened`, so the tombstone still wins — the owner-auth path never bypasses it).
 *   3. A non-owner's keypair still gets `{}` from the engine (it enforces ownership), so a signed-in
 *      non-owner viewing someone else's private item is unchanged from anonymous: not found.
 *   4. An unverified viewer (no active keypair) has no header to present → the anonymous result stands.
 *
 * SECURITY: only ever the CALLER'S OWN keypair is attached (`ownerAuthHeader(viewerUserId)` with the
 * authenticated principal's id). The web never fetches as another identity and never second-guesses
 * the engine's authorization — it merely presents the credential the engine asks for.
 */
export async function fetchItemForViewer(
  identifier: string,
  viewerUserId: string | undefined,
): Promise<ItemMetadata> {
  const anon = await fetchItem(identifier);
  // Resolved (found), a visible darkened tombstone, or a transport error → nothing owner-auth can
  // change. Only a bare not-found for a signed-in viewer is worth a retry with their own keypair.
  if (!viewerUserId || anon.found || anon.darkened || anon.error) return anon;
  const authorization = await ownerAuthHeader(viewerUserId);
  if (!authorization) return anon; // unverified viewer — no active key to present
  return fetchItem(identifier, authorization);
}

export interface SearchDoc {
  identifier: string;
  title: string;
  mediatype: string;
  downloads?: number;
  /** Engagement counts (`advancedsearch.php` surfaces these alongside the doc); used by the
   *  result tiles. 0 when the operator's stat toggles are off. */
  views?: number;
  favorites?: number;
  /** The item's ARCHIVED timestamp (ISO), projected onto the profile-grid docs so the Uploads
   *  list/compact views can show an "Archived" column. Absent on non-profile search surfaces. */
  addeddate?: string;
  /** OPTIONAL facetable fields (archive.org parity), carried on the profile-grid docs so the Uploads
   *  "Filters" rail can group an uploader's items CLIENT-SIDE. Multivalued arrays as authored; `year`
   *  is the single derived publication year. Absent when the item has no such metadata (so a facet
   *  with no values hides). Requested via `fl[]` on the profile fetches only. */
  subject?: string[];
  creator?: string[];
  collection?: string[];
  language?: string[];
  year?: number;
  /** Short PLAIN-TEXT summary of the item's description (the engine removes all markup and cuts
   *  it to a few lines). Show it as text only. Absent when the item has none. */
  description?: string;
}

/** The facet fields a search/my-items doc may carry (see {@link SearchDoc}). */
const FACET_ARRAY_FIELDS = ['subject', 'creator', 'collection', 'language'] as const;

/** Coerce an advancedsearch/my-items JSON value to a string[] (Solr may send a scalar for a single
 *  value), dropping blanks. Undefined when nothing usable is present. */
function toStringArray(v: unknown): string[] | undefined {
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
  const out = arr.filter((x): x is string => typeof x === 'string').map((s) => s.trim()).filter(Boolean);
  return out.length > 0 ? out : undefined;
}

/** Pull the optional facet fields off a response doc, omitting any that are absent/blank so the
 *  client-side rail hides empty facets. Shared by `fetchSearch` and `fetchMyItems`. */
function facetFieldsOf(d: Record<string, unknown>): Pick<SearchDoc, (typeof FACET_ARRAY_FIELDS)[number] | 'year'> {
  const out: Pick<SearchDoc, (typeof FACET_ARRAY_FIELDS)[number] | 'year'> = {};
  for (const key of FACET_ARRAY_FIELDS) {
    const arr = toStringArray(d[key]);
    if (arr) out[key] = arr;
  }
  if (typeof d.year === 'number' && Number.isFinite(d.year)) out.year = d.year;
  else if (typeof d.year === 'string' && /^\d{4}$/.test(d.year.trim())) out.year = Number(d.year.trim());
  return out;
}

/** One mediatype facet bucket for the search rail. */
export interface MediatypeFacet {
  mediatype: string;
  count: number;
}

/** One value of a field (a topic, a creator, a year…) and how many results carry it. */
export interface ValueFacet {
  value: string;
  count: number;
}
/** The fields the search rail lists values for, in archive.org's order. */
export const VALUE_FACET_FIELDS = ['year', 'subject', 'collection', 'creator', 'language'] as const;
export type ValueFacetField = (typeof VALUE_FACET_FIELDS)[number];
export type ValueFacets = Partial<Record<ValueFacetField, ValueFacet[]>>;

function parseValueFacets(data: unknown): ValueFacets {
  const fields = (data as { facet_counts?: { facet_fields?: Record<string, unknown> } })?.facet_counts
    ?.facet_fields;
  const out: ValueFacets = {};
  for (const key of VALUE_FACET_FIELDS) {
    const flat = fields?.[key];
    if (!Array.isArray(flat)) continue;
    const list: ValueFacet[] = [];
    for (let i = 0; i + 1 < flat.length; i += 2) {
      if (typeof flat[i] === 'string' && typeof flat[i + 1] === 'number') {
        list.push({ value: flat[i] as string, count: flat[i + 1] as number });
      }
    }
    if (list.length > 0) out[key] = list;
  }
  return out;
}

export interface SearchResponse {
  docs: SearchDoc[];
  numFound: number;
  /** Present only when value facets were requested (`opts.valueFacets`). */
  valueFacets?: ValueFacets;
  /** Present only when facets were requested; mediatype buckets, biggest first. */
  facets?: MediatypeFacet[];
  error?: string;
}

/** Parse Solr's `facet_counts.facet_fields.mediatype` ([value, count, …]) into typed buckets. */
function parseMediatypeFacets(data: unknown): MediatypeFacet[] {
  const flat = (
    data as { facet_counts?: { facet_fields?: { mediatype?: unknown[] } } }
  )?.facet_counts?.facet_fields?.mediatype;
  if (!Array.isArray(flat)) return [];
  const out: MediatypeFacet[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const mediatype = flat[i];
    const count = flat[i + 1];
    if (typeof mediatype === 'string' && typeof count === 'number') out.push({ mediatype, count });
  }
  return out.sort((a, b) => b.count - a.count || a.mediatype.localeCompare(b.mediatype));
}

/** Query the ITEMS engine search (CONTRACT §6: /advancedsearch.php, IA JSON shape:
 *  { response: { numFound, docs: [...] } }). Returns empty gracefully until the
 *  endpoint is built. Pass `opts.facets` to also request the mediatype facet counts. */
export async function fetchSearch(
  query: string,
  mediatype: string,
  sort = '',
  opts: {
    facets?: boolean;
    valueFacets?: boolean;
    rows?: number;
    start?: number;
    /** Leave the description summary out (a surface that never shows it). Default: included. */
    noDescription?: boolean;
  } = {},
): Promise<SearchResponse> {
  // The visitor's text is one parenthesised group; the engine opens it when it is an AND-list.
  const clauses = [query.trim() && `(${query.trim()})`, mediatype && `mediatype:${mediatype}`]
    .filter(Boolean)
    .join(' AND ');
  // Default page is IA's 50; a caller can raise it (the profile grid loads the FULL upload set so its
  // client-side facet counts are complete). The route clamps at MAX_ROWS (1000).
  const rows = opts.rows && opts.rows > 0 ? String(Math.floor(opts.rows)) : '50';
  const params = new URLSearchParams({ q: clauses || '*:*', output: 'json', rows });
  // Result offset for the pager (archive.org's `start`). The ITEMS engine parses it (parseStart).
  if (opts.start && opts.start > 0) params.set('start', String(Math.floor(opts.start)));
  if (sort) params.set('sort', sort);
  if (opts.facets) params.set('facet', 'true');
  if (opts.facets && opts.valueFacets) {
    for (const f of VALUE_FACET_FIELDS) params.append('facet.field', f);
    params.set('facet.limit', '6');
  }
  // Request the facet fields (subject/creator/collection/language/year) alongside the base doc so the
  // profile grid can facet client-side; the route omits any the item doesn't have.
  for (const f of [
    'identifier',
    'title',
    'mediatype',
    'downloads',
    'views',
    'favorites',
    'addeddate',
    'subject',
    'creator',
    'collection',
    'language',
    'year',
  ])
    params.append('fl[]', f);
  // The list view's description line: a short plain-text summary made by the engine.
  if (!opts.noDescription) params.append('fl[]', 'description');
  try {
    const res = await itemsFetch(`${ITEMS_BASE}/advancedsearch.php?${params.toString()}`, {
      cache: 'no-store',
    });
    if (!res.ok) return { docs: [], numFound: 0, error: `ITEMS search returned ${res.status}` };
    const data = (await res.json()) as {
      response?: { numFound?: number; docs?: Record<string, unknown>[] };
    };
    const raw = data.response?.docs ?? [];
    const docs: SearchDoc[] = raw.map((d) => ({
      identifier: String(d.identifier ?? ''),
      title: typeof d.title === 'string' ? d.title : String(d.identifier ?? ''),
      mediatype: typeof d.mediatype === 'string' ? d.mediatype : 'data',
      downloads: typeof d.downloads === 'number' ? d.downloads : undefined,
      views: typeof d.views === 'number' ? d.views : undefined,
      favorites: typeof d.favorites === 'number' ? d.favorites : undefined,
      addeddate: typeof d.addeddate === 'string' ? d.addeddate : undefined,
      ...facetFieldsOf(d),
      ...(typeof d.description === 'string' && d.description.trim()
        ? { description: d.description }
        : {}),
    }));
    const response: SearchResponse = { docs, numFound: data.response?.numFound ?? docs.length };
    if (opts.facets) response.facets = parseMediatypeFacets(data);
    if (opts.valueFacets) response.valueFacets = parseValueFacets(data);
    return response;
  } catch {
    return { docs: [], numFound: 0, error: 'ITEMS engine unreachable' };
  }
}

/**
 * Items uploaded by a given user (the profile Uploads grid). `uploader:{userId}` is an AND-able
 * field clause the ITEMS search now understands (apps/api `parseQuery`); the web resolves
 * `@handle → userId` before calling this (see lib/profile.ts). Newest-first.
 */
export async function fetchUploads(userId: string): Promise<SearchDoc[]> {
  if (!userId) return [];
  // Load the uploader's FULL public set (cap 1000) so the Uploads "Filters" rail's client-side facet
  // counts are complete for realistic profiles. A very large profile would exceed this and need
  // server-side faceting (out of scope — this slice keeps faceting client-side over the loaded set).
  return (await fetchSearch(`uploader:${userId}`, '', '-addeddate', { rows: 1000, noDescription: true })).docs;
}

/**
 * A single item in the AUTHED "my items" feed — a public `SearchDoc` plus the owner-only fields the
 * owner's own profile grid uses to tell their uploads apart.
 */
export interface MyItemDoc extends SearchDoc {
  visibility: 'public' | 'unlisted' | 'private';
  state: 'draft' | 'active' | 'darked';
  darkened: boolean;
}

/**
 * The signed-in owner's OWN uploads across EVERY visibility (public/unlisted/private) and state,
 * darkened included — the authed complement to {@link fetchUploads} (public-only search). Backs the
 * owner's profile grid so they can see and manage items that never surface in public search.
 *
 * SECURITY: only ever the CALLER'S OWN keypair is presented (`ownerAuthHeader(userId)` with the
 * AUTHENTICATED principal's id — never an id taken from the request). The ITEMS engine scopes the
 * listing to that verified `userId`, so this can only ever return the caller's own items. An
 * unverified viewer (no active key) or any engine error degrades to `[]` (the caller then falls
 * back to the public grid), never throwing into the page render.
 */
export async function fetchMyItems(userId: string): Promise<MyItemDoc[]> {
  if (!userId) return [];
  try {
    // Key recovery is INSIDE the try: a DB / decrypt / config failure degrades to [] (the owner's
    // profile then falls back to the public grid) rather than rejecting into the page render.
    const authorization = await ownerAuthHeader(userId);
    if (!authorization) return []; // unverified owner — no active key to present
    const res = await itemsFetch(`${ITEMS_BASE}/services/my-items`, {
      cache: 'no-store',
      headers: { authorization },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { items?: Record<string, unknown>[] };
    const raw = Array.isArray(data.items) ? data.items : [];
    return raw.map((d) => ({
      identifier: String(d.identifier ?? ''),
      title: typeof d.title === 'string' ? d.title : String(d.identifier ?? ''),
      mediatype: typeof d.mediatype === 'string' ? d.mediatype : 'data',
      downloads: typeof d.downloads === 'number' ? d.downloads : undefined,
      views: typeof d.views === 'number' ? d.views : undefined,
      favorites: typeof d.favorites === 'number' ? d.favorites : undefined,
      addeddate: typeof d.addeddate === 'string' ? d.addeddate : undefined,
      visibility:
        d.visibility === 'private' || d.visibility === 'unlisted' ? d.visibility : 'public',
      state: d.state === 'draft' || d.state === 'darked' ? d.state : 'active',
      darkened: d.darkened === true,
      // Same facet fields as the public grid, so the owner's own Uploads rail facets identically.
      ...facetFieldsOf(d),
    }));
  } catch {
    return [];
  }
}

/**
 * Subcollections of a collection (items that are themselves `mediatype:collection` AND members of
 * this one), via the AND-able `collection:{id} mediatype:collection` query. archive.org groups
 * these apart from regular member items. The collection's own id is always excluded.
 */
export async function fetchSubcollections(collectionId: string): Promise<SearchDoc[]> {
  if (!collectionId) return [];
  return (await fetchSearch(`collection:${collectionId}`, 'collection', '-addeddate')).docs.filter(
    (d) => d.identifier !== collectionId,
  );
}

/**
 * Build result tiles for a known set of identifiers (the profile Favorites grid: the favorite
 * ROWS come from the DB, each item's title/mediatype/counts from its `/metadata`). Missing /
 * unreachable items are dropped. Order is preserved. Bounded by the caller (take N favorites).
 */
export async function fetchItemTiles(identifiers: string[]): Promise<SearchDoc[]> {
  const items = await Promise.all(identifiers.map((id) => fetchItem(id)));
  const tiles: SearchDoc[] = [];
  for (const item of items) {
    if (!item.found) continue;
    const md = item.metadata ?? {};
    const titleVal = md.title;
    const title =
      (Array.isArray(titleVal) ? titleVal[0] : titleVal)?.toString().trim() || item.identifier;
    tiles.push({
      identifier: item.identifier,
      title,
      mediatype: item.mediatype ?? 'data',
      downloads: item.downloads,
      views: item.views,
      favorites: item.favorites,
    });
  }
  return tiles;
}

export interface CollectionStats {
  item_count: number;
  file_count: number;
  /** Total member bytes as a decimal STRING (CONTRACT §1 — byte sizes exceed 2^53; the engine
   *  serializes this as a string so no precision is lost). `formatStorageSize` parses it. */
  storage_size: string;
}

/** Aggregate stats for a collection's public+active members (ITEMS `/services/collection-stats/{id}`).
 *  NOT gated by the stats toggles — it is structural, not engagement. Zeros on any error. */
export async function fetchCollectionStats(identifier: string): Promise<CollectionStats> {
  const empty: CollectionStats = { item_count: 0, file_count: 0, storage_size: '0' };
  try {
    const res = await itemsFetch(
      `${ITEMS_BASE}/services/collection-stats/${encodeURIComponent(identifier)}`,
      { cache: 'no-store' },
    );
    if (!res.ok) return empty;
    const data = (await res.json()) as Partial<Record<keyof CollectionStats, unknown>>;
    return {
      item_count: Number(data.item_count) || 0,
      file_count: Number(data.file_count) || 0,
      // storage_size arrives as a decimal string; keep it as a string (a huge value would lose
      // precision through Number). Tolerate a legacy number too. Fall back to '0'.
      storage_size: data.storage_size != null ? String(data.storage_size) : '0',
    };
  } catch {
    return empty;
  }
}

/**
 * Record a passive page view, SERVER-SIDE, fire-and-forget (ITEMS `POST /services/view/{id}`). The
 * caller gates on `IA_STATS_VIEWS` (never calls this when views are off). `clientIp` — the real
 * visitor address the web app holds (from `x-forwarded-for`/`x-real-ip`) — is forwarded as
 * `x-ia-client-ip`; the engine HASHES it for dedup and never stores it. Errors are swallowed and a
 * 2s timeout bounds it, so a view never blocks or breaks the details render.
 */
export async function recordView(identifier: string, clientIp?: string): Promise<void> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    const headers: Record<string, string> = {};
    if (clientIp) headers['x-ia-client-ip'] = clientIp;
    await itemsFetch(`${ITEMS_BASE}/services/view/${encodeURIComponent(identifier)}`, {
      method: 'POST',
      headers,
      cache: 'no-store',
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));
  } catch {
    /* best-effort: a view is never allowed to fail the page */
  }
}

/** Human-readable byte size for the collection About tab, archive.org-style: "388.8 TB",
 *  "12.3 MB", "512 bytes". Distinct from `formatSize` (the compact "12M" file-browser form).
 *  Accepts the decimal-STRING byte total the engine now sends (CONTRACT §1, STATS-07) as well as a
 *  number/bigint; parses via BigInt when possible so a > 2^53 total still bands correctly, then
 *  folds to a Number only for the fractional display within the chosen unit. */
export function formatStorageSize(bytes: number | string | bigint): string {
  let big: bigint | null = null;
  try {
    if (typeof bytes === 'bigint') big = bytes;
    else if (typeof bytes === 'number') big = Number.isFinite(bytes) ? BigInt(Math.trunc(bytes)) : null;
    else if (/^\d+$/.test(bytes.trim())) big = BigInt(bytes.trim());
  } catch {
    big = null;
  }
  // Fall back to a lenient Number parse for a non-integer/odd input (e.g. a legacy float).
  const n0 = big !== null ? Number(big) : Number(bytes);
  if (big === null && (!Number.isFinite(n0) || n0 <= 0)) return '0 bytes';
  if (big !== null && big <= 0n) return '0 bytes';
  if (big !== null && big < 1024n) return `${big} ${big === 1n ? 'byte' : 'bytes'}`;
  if (big === null && n0 < 1024) return `${Math.round(n0)} ${n0 === 1 ? 'byte' : 'bytes'}`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let n = n0 / 1024;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n >= 100 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

/**
 * Member items of a collection. archive.org answers this with a `collection:<id>` Solr field
 * query; our ITEMS v1 search parses only `mediatype:` + free text against identifier/title
 * (see apps/api `parseQuery`), so that field query does NOT resolve membership yet — it just
 * matches the collection's own identifier. Until the engine indexes a `collection:` field, we:
 *   1. try the field query (so this starts working for free once the engine supports it), and
 *   2. fall back to scanning the catalogue (`*:*`) and reading each item's `collection`
 *      metadata — bounded by SCAN_CAP so a large instance can't fan out unboundedly.
 * The collection's own identifier is always excluded. Best-effort: returns [] on any error.
 */
const COLLECTION_SCAN_CAP = 60;

function collectionOf(md: Record<string, string | string[]> | undefined): string[] {
  const v = md?.collection;
  if (!v) return [];
  return (Array.isArray(v) ? v : [v]).map(String);
}

export async function fetchCollectionMembers(collectionId: string): Promise<SearchDoc[]> {
  // 1. Field query — future-proof, cheap. Drop the collection itself from the results.
  const viaField = (await fetchSearch(`collection:${collectionId}`, '', '-addeddate')).docs.filter(
    (d) => d.identifier !== collectionId,
  );
  if (viaField.length > 0) return viaField;

  // 2. Fallback: scan the catalogue and keep items whose `collection` metadata names this id.
  const all = (await fetchSearch('', '', '-addeddate')).docs
    .filter((d) => d.identifier !== collectionId)
    .slice(0, COLLECTION_SCAN_CAP);
  const resolved = await Promise.all(
    all.map(async (d) => {
      const item = await fetchItem(d.identifier);
      return collectionOf(item.metadata).includes(collectionId) ? d : null;
    }),
  );
  return resolved.filter((d): d is SearchDoc => d !== null);
}

/** Format a 14-digit Wayback timestamp as YYYY-MM-DD HH:MM:SS (24-hour, UTC). */
export function formatTs14(ts: string): string {
  if (!/^\d{14}$/.test(ts)) return ts;
  return (
    `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)} ` +
    `${ts.slice(8, 10)}:${ts.slice(10, 12)}:${ts.slice(12, 14)}`
  );
}
