import { ZipArchive } from 'archiver';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ACCESS_RESTRICTED_KEY,
  isRestrictedValue,
  verifyCompressToken,
} from '@ia-foss/core';
import { lockedNamesOf, mayReadLockedFiles } from '../native/lockedFiles.js';
import { canReadItem } from '../ias3/auth.js';
import { resolveOptionalNativeAuth } from '../native/auth.js';
import { sendBareError, sendLegalUnavailable } from '../native/errors.js';
import { isDarkened } from '../repo/types.js';
import { writeRouteRateLimit } from '../rate-limit.js';

/**
 * Native IA `/compress/{identifier}` surface (archive.org parity: a one-click "download all as
 * ZIP"). `GET /compress/{identifier}` on `{host}` — served from the DOWNLOAD origin alongside the
 * raw-bytes `/download` handler.
 *
 * Streaming: a ZIP is built with `archiver` and piped straight to the response — each member file
 * is read from the content-addressed blob store as a stream and `append`ed, never buffered whole in
 * memory (back-pressure flows from the response through the archive to each blob read). ZIP **store**
 * mode (level 0, no re-compression) is used because item media is already compressed; store also
 * keeps the archive a near-passthrough of the stored bytes.
 *
 * Authz (slice e): gated by `canReadItem(principal, item)` AND `state === 'active'`. public/unlisted
 * active items ZIP for ANYONE (unlisted is only hidden from search); a PRIVATE item ZIPs ONLY for its
 * owner or a privileged role; a draft, absent, or unauthorized-private item is an indistinguishable
 * 404 (never reveal non-public content; mirrors the `/download` bytes gate, now with the same
 * owner/role-scoped private read).
 *
 * Default member set: the item's **original** files (`source === 'original'`). An optional
 * `?files=a.wav,b.wav` (alias `?formats=` reserved for a future format filter) narrows to those
 * originals; unknown names are ignored. An item with **zero** original files (e.g. only
 * derivatives, or no files) → 404 — nothing to compress (documented choice over an empty zip).
 *
 * NOTE: production bytes must be served from the isolated DOWNLOAD_ORIGIN (CONTRACT §5/D29); that
 * origin/edge hardening (attachment is already forced here) layers on top of this route.
 */
export function registerCompressRoutes(app: FastifyInstance): void {
  // Building a whole-item ZIP is compute- and S3-transaction-heavy, so it carries the stricter
  // per-route rate limit (slice f). Inert unless the rate-limit plugin is registered (public mode).
  app.get(
    '/compress/:identifier',
    { config: { rateLimit: writeRouteRateLimit(app.config) } },
    compressHandler,
  );
}

interface CompressQuery {
  files?: string;
  formats?: string;
}

/** Parse `?files=a.wav,b.wav` into a Set of requested filenames, or null when absent/empty. The
 *  `formats` param is accepted as a forward-compatible alias (format-based selection slots in here
 *  once derivatives exist); today both are treated as a literal filename allow-list. */
function parseFileFilter(query: CompressQuery): Set<string> | null {
  const raw = query.files ?? query.formats;
  if (typeof raw !== 'string') return null;
  const names = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return names.length ? new Set(names) : null;
}

/** A ZIP member: the entry name (path within the item) + the blob to read its bytes from. */
interface ZipMember {
  name: string;
  sha256: string;
}

async function compressHandler(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
  const deps = req.server.deps;
  const params = req.params as Record<string, string>;
  const identifier = params.identifier!;

  // Operator toggle (default off): the ZIP build is compute-heavy and multiplies S3 class-A/B
  // transactions (one blob GET per file). When disabled the endpoint is an indistinguishable 404 —
  // the same shape as a missing item — and we short-circuit BEFORE any item lookup or blob work.
  if (!req.server.config.enableZipDownload) {
    return sendBareError(reply, 404, 'item not found');
  }

  // Resolve the FULL verified principal (userId + role) so a private item's OWNER (or a privileged
  // role) can ZIP it, while everyone else keeps the indistinguishable-404 (slice e). Auth is optional;
  // an invalid credential has already been answered with a bare 403.
  const auth = await resolveOptionalNativeAuth(req, reply, deps);
  if (auth.authSent) return reply;
  const principal = auth.principal;

  const item = await deps.repo.getItem(identifier);
  // DARKENED item (moderation 451, D27): the item EXISTS but is legally unavailable, so a 451 legal
  // tombstone rather than the non-disclosing 404 below — and never a ZIP of its bytes. Keyed on THIS
  // item only. 451 is served only to a caller AUTHORIZED to read the item (`canReadItem`): a
  // PUBLIC/UNLISTED darkened item → 451 to everyone; a PRIVATE darkened item → 451 to its owner / a
  // privileged role, and the indistinguishable-404 of the gate below to everyone else — a 451 on a
  // private identifier would otherwise leak that it exists.
  if (item && isDarkened(item) && canReadItem(principal, item)) {
    return sendLegalUnavailable(reply);
  }
  // Read authorization + active only (slice e) — a draft, absent, or unauthorized-private item is an
  // indistinguishable 404. public/unlisted+active ZIP for anyone; a private item ZIPs only for its
  // owner or a privileged role.
  if (!item || !canReadItem(principal, item) || item.state !== 'active') {
    return sendBareError(reply, 404, 'item not found');
  }

  // Access-restricted item (archive.org `access-restricted-item`): the ZIP is gated exactly like the
  // item's individual files. This is ORTHOGONAL to private visibility (slice e) — an access-restricted
  // item is PUBLIC but its bytes need a signed-in user; a valid `LOW` credential (any authenticated
  // principal, mirroring `/download`) also satisfies it. A valid compress token — minted by the web
  // app for a signed-in viewer, in the dedicated `zip` scope — is otherwise required; without it, 403
  // (the item is public, so unlike the 404s above there is nothing to hide, and the client can prompt
  // a sign-in). The `zip` scope means a single-file download token can never unlock the whole archive.
  if (principal == null && isRestrictedValue(item.metadata[ACCESS_RESTRICTED_KEY]?.[0])) {
    const query = req.query as Record<string, unknown>;
    const token = typeof query.token === 'string' ? query.token : '';
    const ok =
      token.length > 0 &&
      verifyCompressToken(
        token,
        { identifier },
        req.server.config.authSecret,
        Math.floor(Date.now() / 1000),
      );
    if (!ok) {
      return sendBareError(reply, 403, 'this item requires sign-in to download');
    }
  }

  const filter = parseFileFilter(req.query as CompressQuery);
  const lockedNames = lockedNamesOf(item);
  const ownerRead = mayReadLockedFiles(principal, item);
  const members: ZipMember[] = [];
  for (const [filename, file] of item.files) {
    const rev = file.currentRevision;
    // Default: originals only (treat a missing source as original — defensive; the schema always
    // sets it). A derivative is excluded unless/until a format filter opts it in (future).
    if (!rev || rev.source === 'derivative') continue;
    if (filter && !filter.has(filename)) continue;
    // Locked files (and anything made from one) never ride along in a ZIP, except for the owner / a privileged role presenting
    // their own keypair (a compress token only proves "signed in", which is not enough for a lock).
    if (lockedNames.has(filename) && !ownerRead) continue;
    members.push({ name: filename, sha256: rev.sha256 });
  }
  members.sort((a, b) => a.name.localeCompare(b.name));

  // Zero originals (or a filter that matched none) → nothing to compress. 404 (documented) rather
  // than handing back an empty archive.
  if (members.length === 0) {
    return sendBareError(reply, 404, 'no files to compress');
  }

  // The first file is opened before anything is sent: if the storage is down, the answer is a 503
  // that says so (StorageUnavailableError), not an archive that breaks off empty.
  const firstStream = await deps.blobStore.get(members[0]!.sha256);

  // ZIP store (level 0): item media is already compressed, so re-deflating wastes CPU for ~no gain.
  const archive = new ZipArchive({ store: true });

  // An archiver stream error (a bad append, a destroyed output) must never crash the process: log
  // and destroy so the error propagates to the HTTP stream (Fastify tears down the connection)
  // instead of surfacing as an unhandled 'error' event.
  archive.on('error', (err) => {
    req.server.log.warn({ err, identifier }, 'compress zip stream error');
    archive.destroy();
  });

  reply
    .header('content-type', 'application/zip')
    .header('content-disposition', `attachment; filename="${sanitizeZipName(identifier)}.zip"`)
    // The archive is untrusted assembled bytes like any download — no sniff. (DOWNLOAD_ORIGIN
    // isolation is enforced at the edge, CONTRACT §5.)
    .header('x-content-type-options', 'nosniff');

  // Feed the archive without blocking the response: each blob is read as a STREAM and appended, so
  // no member file is buffered whole in memory — back-pressure from the response pauses the blob
  // read. A blob read / append failure destroys the archive (handled above).
  const feed = (async () => {
    for (const [i, m] of members.entries()) {
      const stream = i === 0 ? firstStream : await deps.blobStore.get(m.sha256);
      // The archive does not pass on a member's own error: without this, a connection to the
      // storage that breaks in the middle of a file would leave the ZIP waiting for ever.
      stream.once('error', (err) => archive.destroy(err));
      archive.append(stream, { name: m.name });
    }
    await archive.finalize();
  })();
  void feed.catch((err) => {
    req.server.log.warn({ err, identifier }, 'compress append failed');
    archive.destroy(err as Error);
  });

  // Download accounting (CONTRACT §6, D-stats): mirror the /download gate — count ONLY on a fully
  // delivered archive (the readable 'end'), fire-and-forget, one event per included file. HEAD
  // delivers no body, so it never ends the readable with data; gate on GET to be explicit. A stats
  // error is swallowed so it can never break the serve.
  if (req.method === 'GET' && req.server.config.stats.downloads) {
    archive.once('end', () => {
      for (const m of members) {
        void deps.repo.recordDownload(identifier, m.name).catch((err) => {
          req.server.log.warn({ err, identifier, filename: m.name }, 'compress stats increment failed');
        });
      }
    });
  }

  return reply.send(archive);
}

/** Make an identifier safe inside a `Content-Disposition` filename (no quotes/control chars). The
 *  identifier is already `[A-Za-z0-9._-]`-constrained at creation, but sanitize defensively. */
function sanitizeZipName(identifier: string): string {
  return identifier.replace(/["\\\r\n]/g, '_');
}
