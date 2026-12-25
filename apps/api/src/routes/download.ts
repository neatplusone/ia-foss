import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ACCESS_RESTRICTED_KEY,
  isRestrictedValue,
  verifyDownloadToken,
  verifyLockedFileToken,
  verifyStaffFileToken,
} from '@ia-foss/core';
import { canReadItem } from '../ias3/auth.js';
import { resolveOptionalNativeAuth } from '../native/auth.js';
import { sendBareError, sendLegalUnavailable } from '../native/errors.js';
import { contentTypeForFilename, isInlineSafe } from '../native/mime.js';
import { isDarkened } from '../repo/types.js';
import { isFileLocked, lockedFileAllowed } from '../native/lockedFiles.js';
import { isGeneratedFileName } from '../native/itemXml.js';
import { createHash } from 'node:crypto';
import { generatedItemFile } from './metadata.js';
import { serveArchiveMember } from './viewArchive.js';

/**
 * Native IA download surface (CONTRACT §5; matrix §4). `GET /download/{identifier}/{file}`
 * on `{host}`. Anonymous works for public items; `LOW` is attached only to fetch private/
 * dark items (matrix §4). Data flows through the repo + blob store (no DB required this
 * milestone). `cnt=0` is injected by the client to avoid counting a view — accepted and
 * ignored here. Range/resume is honored (matrix §4: `Range` → 206).
 *
 * NOTE: production download bytes must be served from the isolated DOWNLOAD_ORIGIN with
 * forced `Content-Disposition: attachment` + `nosniff` (CONTRACT §5/D29). That edge
 * hardening is an origin/deploy concern layered on top of this route.
 */
export function registerDownloadRoutes(app: FastifyInstance): void {
  app.get('/download/:identifier/*', downloadHandler);
}

/** A stored file the caller has been authorized to read (see {@link resolveReadableFile}). */
export interface ReadableFile {
  identifier: string;
  filename: string;
  rev: { sha256: string; md5: string };
  size: number;
}

/**
 * One of the item's two catalog files (`{id}_meta.xml`, `{id}_files.xml`), which are not stored:
 * the bytes are written from the item's records for this request, after the same gate as a file.
 */
interface GeneratedDownload {
  identifier: string;
  filename: string;
  body: Buffer;
  md5: string;
}

/** A valid, unexpired owner token (`locked` scope) for exactly this item + file. */
function hasValidOwnerToken(
  token: unknown,
  bound: { identifier: string; filename: string },
  secret: string,
): boolean {
  return (
    typeof token === 'string' &&
    token.length > 0 &&
    verifyLockedFileToken(token, bound, secret, Math.floor(Date.now() / 1000))
  );
}

/** A valid, unexpired staff token for exactly this item + file. */
function hasValidStaffToken(
  token: unknown,
  bound: { identifier: string; filename: string },
  secret: string,
): boolean {
  return (
    typeof token === 'string' &&
    token.length > 0 &&
    verifyStaffFileToken(token, bound, secret, Math.floor(Date.now() / 1000))
  );
}

/**
 * The ONE read gate for a stored file's bytes, shared by `/download` and `/view_archive` (which
 * reads inside a stored ZIP): item exists, not darkened, readable by this caller, active, the
 * per-file lock, the sign-in wall, and the blob is present. On refusal the reply has been sent and
 * `null` is returned.
 */
export async function resolveReadableFile(
  req: FastifyRequest,
  reply: FastifyReply,
  /** Check this stored file instead of the one the path names (a ZIP whose member was asked for). */
  filenameOverride?: string,
): Promise<ReadableFile | null> {
  return (await resolveRead(req, reply, filenameOverride, false)) as ReadableFile | null;
}

/**
 * The gate itself. With `serveGenerated`, a request for one of the item's two catalog names is
 * answered — once every check a stored file would face has passed — with the generated file.
 */
async function resolveRead(
  req: FastifyRequest,
  reply: FastifyReply,
  filenameOverride: string | undefined,
  serveGenerated: boolean,
): Promise<ReadableFile | GeneratedDownload | null> {
  const deps = req.server.deps;

  // Resolve the FULL verified principal (userId + role), not a bare "a key was presented" boolean —
  // the private-read authorization below is owner/role-scoped (slice e). Auth is optional; an invalid
  // credential has already been answered with a bare 403, so bail.
  const auth = await resolveOptionalNativeAuth(req, reply, deps);
  if (auth.authSent) return null;
  const principal = auth.principal;

  const params = req.params as Record<string, string>;
  const identifier = params.identifier!;
  const filename = filenameOverride ?? (params['*'] ?? '').replace(/^\/+/, '');

  const item = await deps.repo.getItem(identifier);
  if (!item) {
    sendBareError(reply, 404, 'item not found');
    return null;
  }
  // DARKENED item (moderation 451, D27): the item EXISTS but is legally unavailable, so 451 — not the
  // 404 below (which hides absent/private items) and not a 403. Keyed on THIS item only; no other item
  // sharing its payload is affected.
  //   Visibility interaction: 451 is served only to a caller AUTHORIZED to read the item
  //   (`canReadItem`). So a PUBLIC/UNLISTED darkened item → 451 to EVERYONE (anyone may read it), and a
  //   PRIVATE darkened item → 451 to its OWNER / a privileged role (who are authorized to see it),
  //   while every other caller falls through to the normal private gate below (404) — a 451 on a
  //   private identifier would otherwise leak that it exists, so darken never widens private visibility.
  // The OWNER'S LINK to a file of their own PRIVATE item. A browser cannot present the owner's
  // upload key to this origin, so the web app — after checking the signed-in user created the item
  // — signs a short-lived token bound to this exact item + file (the same `locked`-scope token an
  // owner gets for a locked file). It opens that one file and nothing else: not the item's other
  // files, not its metadata, not any other item. Only a PRIVATE item consults it here; for public
  // and unlisted items the token keeps its narrower locked-file meaning below.
  const ownerLink =
    item.visibility === 'private' &&
    hasValidOwnerToken(
      (req.query as Record<string, unknown>).token,
      { identifier, filename },
      req.server.config.authSecret,
    );
  // A STAFF LINK: the same idea for a moderator or administrator looking at someone else's
  // private item. They may read it anyway (with their key); the web app mints this five-minute,
  // one-file token only after they asked for it and that was written to the audit log.
  const staffLink =
    item.visibility === 'private' &&
    hasValidStaffToken(
      (req.query as Record<string, unknown>).token,
      { identifier, filename },
      req.server.config.authSecret,
    );
  const mayRead = canReadItem(principal, item) || ownerLink || staffLink;
  if (isDarkened(item) && mayRead) {
    sendLegalUnavailable(reply);
    return null;
  }
  // Read authorization (slice e) + active-only. public/unlisted are readable by anyone (unlisted is
  // only hidden from search); a private item is readable ONLY by its owner or a privileged role. A
  // draft / non-active item is treated as absent for everyone (parity with /metadata + /compress,
  // otherwise a non-active item's BYTES would serve here while its metadata returns {}). An
  // unauthorized or non-active read gets the SAME non-disclosing 404 as an absent item.
  if (!mayRead || item.state !== 'active') {
    sendBareError(reply, 404, 'item not found');
    return null;
  }

  // Access-restricted items (archive.org's `access-restricted-item`): the item stays public — it is
  // listed and its /details page renders — but its file BYTES require a logged-in user. The web app,
  // having verified the session, proves that by minting a short-lived signed `?token=` bound to this
  // exact identifier+filename; a valid ias3 LOW credential also satisfies it. An anonymous request
  // with no valid token is refused HERE, because the UI wall alone cannot protect the bytes served
  // from this origin (CONTRACT §5). The 403 is distinct from the 404 above so the client can prompt
  // a sign-in rather than treat the file as missing.
  //
  // This is ORTHOGONAL to private visibility (slice e): an access-restricted item is PUBLIC (listed,
  // its /details renders) but its BYTES need a signed-in user; a valid `LOW` credential (any
  // authenticated principal) also satisfies it. It is deliberately NOT entangled with `canReadItem` —
  // the gate above already authorized the read; this is the separate login-gated-download path.
  //
  // A LOCKED file (per-file lock, see native/lockedFiles.ts) is stricter and decided first: only the
  // owner / a privileged role, or a `locked`-scope token, may read it — being signed in is not enough,
  // and passing this check also satisfies the login gate (the owner is by definition signed in).
  const fileLocked = isFileLocked(item, filename);
  if (
    fileLocked &&
    !staffLink &&
    !lockedFileAllowed(
      principal,
      item,
      { identifier, filename },
      (req.query as Record<string, unknown>).token,
      req.server.config.authSecret,
    )
  ) {
    sendBareError(reply, 403, 'this file is locked and not available for download');
    return null;
  }
  if (
    !fileLocked &&
    !ownerLink &&
    !staffLink &&
    principal == null &&
    isRestrictedValue(item.metadata[ACCESS_RESTRICTED_KEY]?.[0])
  ) {
    const query = req.query as Record<string, unknown>;
    const token = typeof query.token === 'string' ? query.token : '';
    const nowSeconds = Math.floor(Date.now() / 1000);
    const ok =
      token.length > 0 &&
      verifyDownloadToken(token, { identifier, filename }, req.server.config.authSecret, nowSeconds);
    if (!ok) {
      sendBareError(reply, 403, 'this item requires sign-in to download');
      return null;
    }
  }

  // Bytes that not everyone may read (a private item, a locked file, a sign-in-only item) must not
  // be kept by a browser or anything in between: a stored copy would outlive the signed link, a
  // later lock, or a takedown. Set once the file is known to exist, so every way of answering
  // (whole file, a range, HEAD) carries it.
  const forbidCaching = (): void => {
    if (
      item.visibility === 'private' ||
      fileLocked ||
      isRestrictedValue(item.metadata[ACCESS_RESTRICTED_KEY]?.[0])
    ) {
      reply.header('cache-control', 'private, no-store');
    }
  };

  // The item's catalog files: nothing is stored under these names, and everything above — who may
  // read the item, darkening, the sign-in wall — has already been decided exactly as for a file.
  if (serveGenerated && isGeneratedFileName(identifier, filename)) {
    // A link signed for ONE file of a private item must not open the item's whole catalog: these
    // two files describe every file and all the metadata, which `/metadata` gives such a caller
    // nothing of. Only someone who may read the item itself gets them.
    if (!canReadItem(principal, item)) {
      sendBareError(reply, 404, 'file not found');
      return null;
    }
    // Null for an item with too many files to list in one request: then there is no such file.
    const body = generatedItemFile(item, filename);
    if (!body) {
      sendBareError(reply, 404, 'file not found');
      return null;
    }
    forbidCaching();
    return { identifier, filename, body, md5: createHash('md5').update(body).digest('hex') };
  }

  const rev = item.files.get(filename)?.currentRevision;
  if (!rev) {
    sendBareError(reply, 404, 'file not found');
    return null;
  }
  const stat = await deps.blobStore.stat(rev.sha256);
  if (!stat) {
    sendBareError(reply, 404, 'file not found');
    return null;
  }
  forbidCaching();

  return { identifier, filename, rev, size: stat.size };
}

/**
 * archive.org's address for a file INSIDE a stored ZIP: `/download/{id}/{file.zip}/{member}`.
 * Returns the ZIP's name and the member path when the request path is not itself a stored file but
 * starts with one that is a ZIP. Nothing is disclosed here: the caller still runs the full gate on
 * the ZIP before reading it.
 */
async function archiveMemberPath(
  req: FastifyRequest,
): Promise<{ archive: string; member: string } | null> {
  const params = req.params as Record<string, string>;
  const filename = (params['*'] ?? '').replace(/^\/+/, '');
  const lower = filename.toLowerCase();
  const zipAt = lower.indexOf('.zip/');
  const tarAt = lower.indexOf('.tar/');
  const at = zipAt < 0 ? tarAt : tarAt < 0 ? zipAt : Math.min(zipAt, tarAt);
  if (at < 0) return null;
  const archive = filename.slice(0, at + 4);
  const member = filename.slice(at + 5);
  if (!member) return null;
  const item = await req.server.deps.repo.getItem(params.identifier!);
  if (!item || item.files.has(filename) || !item.files.has(archive)) return null;
  return { archive, member };
}

async function downloadHandler(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
  const deps = req.server.deps;
  const inside = await archiveMemberPath(req);
  if (inside) return serveArchiveMember(req, reply, inside.archive, inside.member);
  // The catalog files exist only where the operator turned them on (`IA_ITEM_XML`).
  const file = await resolveRead(req, reply, undefined, req.server.config.itemXml);
  if (!file) return reply;
  // A generated catalog file is a few bytes in memory; a stored file is read from the blob store.
  const generated = 'body' in file ? file : null;
  const { identifier, filename } = file;
  const rev = 'body' in file ? { sha256: '', md5: file.md5 } : file.rev;
  const stat = { size: 'body' in file ? file.body.length : file.size };

  // Content-Type from the filename extension — the item `format` is a human label, not a media type.
  const contentType = contentTypeForFilename(filename);
  // Untrusted raw bytes (CONTRACT §5/D29). PASSIVE media (raster images, audio, video, plain text)
  // may be shown by the browser when the URL is opened directly, as on archive.org; every other
  // type — anything that could run script or pull in other resources — is forced to download, and
  // `?download=1` forces a download of anything. `nosniff` pins the declared type, and the CSP makes
  // the response inert even if displayed: no script, no plugins, no frames, no forms, no subresources
  // beyond the file's own bytes. Two policies:
  //   - attachment → `default-src 'none'; sandbox` (the strictest; nothing is meant to render).
  //   - inline     → the same `default-src 'none'` plus img/media `'self'`, WITHOUT `sandbox`: a
  //     sandboxed document has an opaque origin, so `'self'` no longer matches the file's own URL and
  //     the browser's audio/video page cannot load it (verified in Chrome). Inline types are passive
  //     formats whose page is built by the browser itself — there is no attacker markup to sandbox.
  // The DOWNLOAD_ORIGIN's domain isolation is enforced at the edge, not here.
  const forceDownload = (req.query as Record<string, unknown> | undefined)?.download === '1';
  const disposition = !forceDownload && isInlineSafe(contentType) ? 'inline' : 'attachment';
  reply
    .header('content-type', contentType)
    .header('accept-ranges', 'bytes')
    .header('etag', `"${rev.md5}"`)
    .header('content-disposition', dispositionHeader(disposition, filename))
    .header(
      'content-security-policy',
      disposition === 'inline'
        ? "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"
        : "default-src 'none'; sandbox; frame-ancestors 'none'",
    )
    .header('x-content-type-options', 'nosniff');
  // Passive media may be READ by the app origin's scripts (and by no other origin): players that
  // route audio through Web Audio — Webamp, visualizers — request it in CORS mode and fail with
  // "no supported source" without this. No credentials are involved (login-gated files use the
  // signed `?token=` in the URL), so this grants the app nothing it could not already fetch
  // server-side. Active/unknown types never get it.
  if (disposition === 'inline') {
    reply
      .header('access-control-allow-origin', new URL(req.server.config.baseUrl).origin)
      .header('access-control-expose-headers', 'Content-Length, Content-Range, Accept-Ranges')
      // The edge sets `same-origin` by default; inline media is embedded by the app, cross-site.
      .header('cross-origin-resource-policy', 'cross-origin');
  }

  const range = parseRange(req.headers['range'], stat.size);

  // HEAD: headers only. Fastify would otherwise pipe (and discard) the whole blob stream, which on an
  // object-storage backend means fetching the entire object for a request that returns no body.
  // The payload is an EMPTY stream on purpose: Fastify's auto-HEAD hook rewrites content-length to 0
  // for an undefined/string payload, but leaves it alone for a stream.
  if (req.method === 'HEAD') {
    if (range) {
      return reply
        .status(206)
        .header('content-range', `bytes ${range.start}-${range.end}/${stat.size}`)
        .header('content-length', String(range.end - range.start + 1))
        .send(Readable.from([]));
    }
    return reply.status(200).header('content-length', String(stat.size)).send(Readable.from([]));
  }

  if (generated) {
    // Not counted as a download: there is no stored file to count it against.
    if (range) {
      return reply
        .status(206)
        .header('content-range', `bytes ${range.start}-${range.end}/${stat.size}`)
        .send(generated.body.subarray(range.start, range.end + 1));
    }
    return reply.status(200).send(generated.body);
  }

  if (range) {
    const stream = await deps.blobStore.getRange(rev.sha256, range.start, range.end);
    return reply
      .status(206)
      .header('content-range', `bytes ${range.start}-${range.end}/${stat.size}`)
      .header('content-length', String(range.end - range.start + 1))
      .send(stream);
  }

  // Acquire the blob. NOTE: the local-FS store returns a `createReadStream` whose file descriptor
  // opens ASYNCHRONOUSLY — `get()` resolves BEFORE the open completes, so a directory at the blob
  // path or a delete-after-stat lets `get()` (and `stat()`) succeed while the read stream then emits
  // an `error` mid-serve. Counting right here (the old behaviour) therefore counted a download that
  // never actually delivered its bytes (REINSPECT-02).
  const stream = await deps.blobStore.get(rev.sha256);

  // Download accounting (CONTRACT §6, D-stats): count ONLY once the blob stream has been fully read
  // and handed to the response — i.e. a genuinely completed full-body serve, never merely because
  // `get()` resolved.
  //  - HEAD (Fastify auto-serves HEAD for a GET route, discarding the body) must NOT count — no bytes
  //    are delivered, so `req.method === 'GET'` gates it.
  //  - Range/206 continuations returned above are NOT counted, so a resumed/segmented download is at
  //    most one count.
  //  - A stream that errors mid-serve — the createReadStream fd open failing AFTER `get()` resolved (a
  //    directory at the blob path, a delete-after-stat) — emits `error`, never `end`, so it is NOT
  //    counted. An aborted/destroyed stream emits `close` (not `end`) and is likewise not counted.
  //    `end` fires exactly once, only when the whole body was successfully read out.
  // Gated by the operator toggle; FIRE-AND-FORGET so a stats write can never block or fail the serve.
  if (req.method === 'GET' && req.server.config.stats.downloads) {
    stream.once('end', () => {
      void deps.repo.recordDownload(identifier, filename).catch((err) => {
        req.server.log.warn({ err, identifier, filename }, 'download stats increment failed');
      });
    });
  }

  return reply.status(200).header('content-length', String(stat.size)).send(stream);
}

/**
 * `Content-Disposition` for a file of any name. A header value may only hold plain ASCII: a name
 * such as "Kelionė 500 dienų.webm" put there as it is makes the server refuse to send the answer at
 * all. So the plain `filename=` carries an ASCII stand-in, and `filename*=` (RFC 5987/6266) carries
 * the real name percent-encoded, which every current browser prefers.
 */
export function dispositionHeader(disposition: string, name: string): string {
  const base = name.split('/').pop() ?? name;
  const ascii = base.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const star = encodeURIComponent(base).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return ascii === base ? `${disposition}; filename="${ascii}"` : `${disposition}; filename="${ascii}"; filename*=UTF-8''${star}`;
}

interface ByteRange {
  start: number;
  end: number;
}

function parseRange(header: string | string[] | undefined, size: number): ByteRange | null {
  const h = Array.isArray(header) ? header[0] : header;
  if (!h) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m) return null;
  const startRaw = m[1]!;
  const endRaw = m[2]!;
  if (startRaw === '' && endRaw === '') return null;
  let start: number;
  let end: number;
  if (startRaw === '') {
    const n = Number.parseInt(endRaw, 10);
    if (n <= 0) return null;
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number.parseInt(startRaw, 10);
    end = endRaw === '' ? size - 1 : Number.parseInt(endRaw, 10);
  }
  if (start > end || start >= size) return null;
  if (end >= size) end = size - 1;
  return { start, end };
}
