import { StorageUnavailableError } from '../storage/storageFailure.js';
import { writableFileMeta } from '../repo/fileMeta.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Readable } from 'node:stream';
import {
  ACCESS_RESTRICTED_KEY,
  AppError,
  exceedsUploadCap,
  IdentifierSchema,
  isRestrictedValue,
  streamByteCap,
  verifyDownloadToken,
  type MetadataMap,
  type Visibility,
  allowedVisibilities,
  defaultVisibility,
  isVisibilityAllowed,
  isStaffRole,
} from '@ia-foss/core';
import type { AppDeps } from '../deps.js';
import {
  canReadItem,
  keypairCanMutateItem,
  parseLowAuthorization,
  type VerifiedKeypair,
} from '../ias3/auth.js';
import {
  parseArchiveMetadataHeaders,
  parseFileMetaHeaders,
  parseIas3ControlHeaders,
  parseVisibilityHeader,
} from '../ias3/headers.js';
import { S3Error, S3Errors, sendS3Error } from '../ias3/errors.js';
import { BlobSizeLimitError } from '../storage/blobStore.js';
import {
  isDarkened,
  ItemDarkenedError,
  IdentifierHeldError,
  ItemNotOwnedError,
  ItemExistsError,
  AddedNameError,
  StaffUnlockError,
  CollectionGoneError,
  QuotaExceededError,
  type StorageReservation,
} from '../repo/types.js';
import { enforceWriteRateLimit } from '../rate-limit.js';
import { contentTypeForFilename } from '../native/mime.js';
import { isFileLocked, lockedFileAllowed } from '../native/lockedFiles.js';
import { isGeneratedFileName } from '../native/itemXml.js';
import type { SealedBlob } from '../storage/blobStore.js';
import { enqueueDerive } from '../derive/queue.js';
import {
  refusedCollectionMessage,
  refusedCollections,
  withDefaultCollection,
} from '../native/collections.js';
import type { ItemRepository, StoredItem } from '../repo/types.js';

/**
 * ias3 S3-compatible surface (CONTRACT §7, D28; matrix §2). Hosted at `s3.us.archive.org`
 * by the `ia` client; here mounted at the API root. Single whole-body PUT (NO multipart,
 * D28), LOW auth, IA S3-XML errors. Registered inside an encapsulated scope with its own
 * error handler so a thrown `S3Error` (or any throw) serializes to IA XML, never the
 * native `{error:{code,message}}` envelope.
 */

// CONTRACT §6.1 — reserved identifiers excluded at creation (case-insensitive).
export const RESERVED_IDENTIFIERS = new Set([
  'search',
  'details',
  'download',
  'compress',
  'view_archive',
  'metadata',
  'services',
  'account',
  'web',
  'cdx',
  'advancedsearch',
  'admin',
  'api',
  'internal',
  // /healthz and /healthz/storage answer for the service itself (monitoring).
  'healthz',
]);

export function registerIas3Routes(app: FastifyInstance): void {
  app.register(async (scope) => {
    // A file is bytes whatever type it says it is: a `.json` file sent as `application/json` (rclone
    // does) must reach the blob store as sent, not be parsed by the JSON parser the native routes
    // keep — that stored such files empty. Only this scope changes; it holds no JSON routes.
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', (_req, payload, done) => done(null, payload));
    // Any uncaught error on the ias3 surface → IA S3-XML (CONTRACT §7).
    scope.setErrorHandler((err, req, reply) => {
      if (err instanceof S3Error) {
        return sendS3Error(reply, err, resourceOf(req));
      }
      // The archive's storage failed on its side or did not answer (already logged by the store).
      // 503 is what S3 clients (rclone, `ia`) wait on and send again; the header tells this
      // archive's web app it is the storage and not the rate limit (also 503, SlowDown).
      if (err instanceof StorageUnavailableError) {
        reply.header('retry-after', '60').header('x-ia-storage', 'unavailable');
        return sendS3Error(reply, S3Errors.storageUnavailable(resourceOf(req)), resourceOf(req));
      }
      // WRITE FREEZE (#6): a repo mutation (ensureItem / putFileRevision / deleteFile) refused because
      // the item is DARKENED — re-asserted inside its transaction under the item-row lock, so an upload
      // begun before an uphold cannot commit after it. Render it as the S3-XML 451 legal tombstone.
      if (err instanceof ItemDarkenedError) {
        return sendS3Error(reply, S3Errors.unavailableForLegalReasons(resourceOf(req)), resourceOf(req));
      }
      // The name belonged to an item deleted a short while ago and is not given out again yet.
      if (err instanceof IdentifierHeldError) {
        return sendS3Error(reply, S3Errors.invalidArgument(resourceOf(req), err.message), resourceOf(req));
      }
      // The item changed hands between the permission check and the write: refused, nothing written.
      if (err instanceof StaffUnlockError) {
        return sendS3Error(reply, S3Errors.accessDenied(resourceOf(req)), resourceOf(req));
      }
      if (err instanceof CollectionGoneError) {
        return sendS3Error(reply, S3Errors.accessDenied(resourceOf(req)), resourceOf(req));
      }
      if (err instanceof ItemNotOwnedError) {
        return sendS3Error(reply, S3Errors.accessDenied(resourceOf(req)), resourceOf(req));
      }
      // A file-editor addition whose name the item no longer allows: nothing was kept.
      if (err instanceof AddedNameError) {
        return sendS3Error(reply, S3Errors.nameConflict(resourceOf(req), err.message), resourceOf(req));
      }
      // A create-only bucket PUT lost to an item made meanwhile: nothing of that item was touched.
      if (err instanceof ItemExistsError) {
        return sendS3Error(reply, S3Errors.bucketAlreadyExists(resourceOf(req)), resourceOf(req));
      }
      // Rate limiting is cross-cutting (slice f): the limiter throws `AppError('RATE_LIMITED')` that
      // must NOT be reshaped into an S3-XML 500 here. It carries its own status (429) and the native
      // `{error:{code,message}}` envelope — the body shape is immaterial to the `ia` client, which
      // retries on the 429 status alone (CONTRACT §7). Narrowed to RATE_LIMITED so any OTHER domain
      // AppError still renders as proper S3 XML (review minor A).
      if (err instanceof AppError && err.code === 'RATE_LIMITED') {
        return reply.status(err.httpStatus).send({
          error: { code: err.code, message: err.message },
        });
      }
      req.log.error(err);
      return sendS3Error(reply, S3Errors.internal(), resourceOf(req));
    });

    // The write / mutate endpoints carry a PER-KEYPAIR write limit (slice f, review #1), enforced
    // inside each handler AFTER credential verification (so a forged/unverified credential cannot
    // consume or exhaust a real key's bucket) — NOT a per-route per-IP override, which would both
    // lump every browser upload (one proxy IP) into a single bucket and let a shared-IP caller
    // throttle others. The lenient GLOBAL per-IP ceiling still applies to these routes as a safety
    // net. GET stays under the global limit only.
    scope.put('/:identifier', makeBucketHandler);
    scope.put('/:identifier/*', uploadHandler);
    scope.get('/:identifier/*', getFileHandler);
    scope.delete('/:identifier/*', deleteHandler);
  });
}

// --- Handlers --------------------------------------------------------------

async function makeBucketHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const deps = req.server.deps;
  const principal = await requireVerifiedAuth(req, deps);
  // Per-keypair write limit, counted only on this VERIFIED request (slice f, review #1).
  enforceWriteRateLimit(req.server.writeRateLimiter, principal.accessKey);
  const identifier = requireValidIdentifier(
    (req.params as Record<string, string>).identifier,
    true,
  );

  // Drain any body a client sent with the bucket create so the connection can close.
  await drain(req.body);

  const metadata = parseArchiveMetadataHeaders(req.raw.headers, 'meta');
  // Visibility is a COLUMN, transported out-of-band (addendum §SESSION-03): drop any stray
  // `visibility` metadata key so `x-archive-meta*-visibility` can never become a metadata row,
  // then decode the dedicated header (a bogus value is an IA 400 thrown BEFORE any write).
  dropVisibilityMetadata(metadata);
  const asked = resolveVisibility(req, `/${identifier}`);
  // Create-only (the website's new-item upload): an identifier in use is refused, never merged into.
  const { createOnly } = parseIas3ControlHeaders(req.raw.headers);

  // Ownership authorization BEFORE any merge (addendum §SESSION-01/§SESSION-03): a PUT onto an
  // EXISTING item — including a visibility change — must come from its owner or a privileged
  // role; a fresh create stamps the owner and sets visibility atomically.
  const existing = await deps.repo.getItem(identifier);
  if (existing && createOnly) throw S3Errors.bucketAlreadyExists(`/${identifier}`);
  if (existing && !keypairCanMutateItem(principal, existing)) {
    throw S3Errors.accessDenied(`/${identifier}`);
  }
  // WRITE FREEZE (#6): a bucket make / metadata merge / visibility change on a DARKENED item is a
  // mutation — 451 it (the caller is already ownership-checked). Early refusal before any merge; the
  // authoritative freeze is re-asserted inside ensureItem's tx under the item-row lock.
  if (existing && isDarkened(existing)) {
    throw S3Errors.unavailableForLegalReasons(`/${identifier}`);
  }
  const visibility = permittedVisibility(asked, existing, `/${identifier}`);
  const stored = await collectionChecked(deps.repo, principal, metadata, existing, `/${identifier}`);
  const item = await deps.repo.ensureItem({
    identifier,
    metadata: stored,
    visibility,
    createIfAbsent: true,
    // Made meanwhile by anyone: ItemExistsError → 409, and that item is not touched.
    ...(createOnly ? { onlyIfAbsent: true } : {}),
    createdById: principal.userId,
    // Staff changing someone else's item: no unlocking, and a record with the change (decided
    // under the item's row lock); a member adds only to collections that still exist.
    editor: { userId: principal.userId ?? null, accessKey: principal.accessKey },
    collectionsMustExist: !isStaffRole(principal.role),
    // The owner this request was authorised against: if the item was moved to another account
    // meanwhile, nothing is written (decided under the item's row lock).
    // Seen as absent: if someone else creates it before this write, nothing of theirs is touched.
    ...(existing?.createdById
      ? { onlyIfOwnedBy: existing.createdById }
      : !existing && principal.userId
        ? { onlyIfOwnedBy: principal.userId }
        : {}),
  });
  // Create-race guard: we saw no item but one now exists under another owner (ensureItem did
  // NOT merge on the losing side) → reject rather than return a success for a foreign item.
  if (!existing && item && !keypairCanMutateItem(principal, item)) {
    throw S3Errors.accessDenied(`/${identifier}`);
  }
  reply.status(200).send();
}

async function uploadHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const deps = req.server.deps;
  const config = req.server.config;
  const principal = await requireVerifiedAuth(req, deps);
  // Per-keypair write limit, counted only on this VERIFIED request (slice f, review #1). Checked
  // before any blob staging so an over-limit upload is rejected cheaply.
  enforceWriteRateLimit(req.server.writeRateLimiter, principal.accessKey);

  const params = req.params as Record<string, string>;
  const identifier = requireValidIdentifier(params.identifier, true);
  const filename = normalizeKey(params['*'] ?? '');
  if (!filename) throw S3Errors.invalidUri(`/${identifier}/`);
  const resource = `/${identifier}/${filename}`;
  // `{id}_meta.xml` and `{id}_files.xml` are written by this engine from the item's own records
  // (served by `/download`); an uploaded file can never take either name.
  if (isGeneratedFileName(identifier, filename)) throw S3Errors.accessDenied(resource);

  const control = parseIas3ControlHeaders(req.raw.headers);
  const metadata = parseArchiveMetadataHeaders(req.raw.headers, 'meta');
  const fileMeta = writableFileMeta(parseFileMetaHeaders(req.raw.headers));
  // Visibility is a COLUMN (addendum §SESSION-03): strip any `visibility` metadata key so it can
  // never become a metadata row, then decode the dedicated header (a bogus value is an IA 400
  // thrown BEFORE any blob write). Absent header → undefined: a plain file PUT leaves an existing
  // item's visibility untouched and defaults a fresh item to public.
  dropVisibilityMetadata(metadata);
  const asked = resolveVisibility(req, resource);

  // Per-file cap (CONTRACT quotas, §SESSION-04): reject EARLY on the declared content-length so an
  // oversize single PUT is refused before any blob is staged. The declared length is advisory (a
  // client can omit or under-declare it over chunked encoding), so it is re-checked against the
  // ACTUAL sealed size after sealing, and the stream itself is capped (below). 0 = unlimited.
  const maxUploadBytes = config.quotas.maxUploadBytes;
  const declaredSize = parseContentLength(req.raw.headers['content-length']);
  if (declaredSize !== null && exceedsUploadCap(declaredSize, maxUploadBytes)) {
    throw S3Errors.entityTooLarge(resource);
  }

  // Ownership authorization BEFORE any metadata merge OR blob write (addendum §SESSION-01):
  // a PUT onto an EXISTING item (including a visibility change) must come from its owner or a
  // privileged role. Resolve the current item first and reject a non-owner here, before
  // ensureItem merges headers / changes visibility or the blob store seals bytes.
  // Of the item's files only this one is needed (its current size, for the quota): an item can hold
  // thousands, and every PUT into it would otherwise read them all.
  const existing = await deps.repo.getItem(identifier, { onlyFiles: [filename] });
  if (existing && !keypairCanMutateItem(principal, existing)) {
    throw S3Errors.accessDenied(resource);
  }
  // WRITE FREEZE (#6): a file PUT onto a DARKENED item is frozen — 451 it before any blob is staged.
  // The authoritative freeze is re-asserted under the item-row lock inside ensureItem (metadata/
  // visibility) and putFileRevision (the file seal), so an upload racing an uphold cannot commit.
  if (existing && isDarkened(existing)) {
    throw S3Errors.unavailableForLegalReasons(resource);
  }

  // Ensure the target item (auto-make-bucket). Absent + not auto → NoSuchBucket. On a create
  // the owner is stamped from the verified keypair and visibility is set atomically (never
  // overwritten on a later merge); an owner-authorized visibility change updates the column.
  const visibility = permittedVisibility(asked, existing, resource);
  const stored = await collectionChecked(deps.repo, principal, metadata, existing, resource);
  const item = await deps.repo.ensureItem({
    identifier,
    onlyFiles: [filename],
    metadata: stored,
    visibility,
    createIfAbsent: control.autoMakeBucket,
    createdById: principal.userId,
    // Staff changing someone else's item: no unlocking, and a record with the change (decided
    // under the item's row lock); a member adds only to collections that still exist.
    editor: { userId: principal.userId ?? null, accessKey: principal.accessKey },
    collectionsMustExist: !isStaffRole(principal.role),
    // The owner this request was authorised against: if the item was moved to another account
    // meanwhile, nothing is written (decided under the item's row lock).
    // Seen as absent: if someone else creates it before this write, nothing of theirs is touched.
    ...(existing?.createdById
      ? { onlyIfOwnedBy: existing.createdById }
      : !existing && principal.userId
        ? { onlyIfOwnedBy: principal.userId }
        : {}),
  });
  if (!item) throw S3Errors.noSuchBucket(`/${identifier}`);
  // Create-race guard: we saw no item but one now exists under another owner (ensureItem did
  // NOT merge on the losing side of the race) → reject before writing any blob.
  if (!existing && !keypairCanMutateItem(principal, item)) {
    throw S3Errors.accessDenied(resource);
  }

  // Storage quota (addendum §SESSION-04): charged to the item OWNER (createdById); logical
  // (dedup-/overwrite-aware) accounting. An unowned/legacy item is not charged. cap 0 = unlimited.
  const owner = item.createdById ?? null;
  const cap = config.quotas.maxStorageBytesPerUser;
  const currentRevisionSize = item.files.get(filename)?.currentRevision?.size ?? 0n;
  // Enforce (and account) storage only for an OWNED item under a real cap; `quotaCtx` narrows owner.
  const quotaCtx =
    owner != null && cap > 0 ? { userId: owner, cap, reservedCharge: 0n } : undefined;

  // STAGE A RESERVATION before sealing. With a cap it reserves the declared growth (or the owner's
  // full remaining headroom for an unknown-length upload) and rejects early if it cannot fit — so a
  // doomed upload never writes a blob (no orphan). With an unlimited cap it reserves nothing but
  // still returns the per-file stream ceiling. An unowned item is not charged, only stream-capped.
  const reservation: StorageReservation =
    owner != null
      ? await deps.repo.reserveStorage({
          userId: owner,
          cap,
          maxUploadBytes,
          currentRevisionSize,
          declaredSize,
        })
      : { ok: true, charge: 0n, streamCap: streamByteCap(maxUploadBytes, null) };
  if (!reservation.ok) throw S3Errors.quotaExceeded(resource);

  let committed = false;
  let sealed: SealedBlob | undefined;
  try {
    // Stage → hash → seal content-addressed blob (CONTRACT §1 payload domain, §8.4), aborting the
    // stream if it exceeds the reservation's hard ceiling (an unknown-length or lying upload is cut
    // off mid-stream and leaves no sealed blob).
    const body = asReadable(req.body);
    try {
      sealed = await deps.blobStore.put(body, { limitBytes: reservation.streamCap });
    } catch (err) {
      if (err instanceof BlobSizeLimitError) throw S3Errors.entityTooLarge(resource);
      throw err;
    }

    // Authoritative per-file cap on the ACTUAL sealed size — a client can under-declare or omit
    // content-length, so the sealed size is the source of truth (§SESSION-04 "fail closed").
    if (exceedsUploadCap(BigInt(sealed.size), maxUploadBytes)) {
      throw S3Errors.entityTooLarge(resource);
    }

    // A body that ended short of the length it declared is not a whole file: HTTP framing
    // normally turns that into an error, but a revision is never made from fewer bytes than promised.
    if (declaredSize !== null && BigInt(sealed.size) !== declaredSize) {
      throw S3Errors.incompleteBody(resource);
    }

    // Verify Content-MD5 when present (the `ia` client sends HEX md5; matrix §2.1/§6).
    if (control.contentMd5 && control.contentMd5.toLowerCase() !== sealed.md5.toLowerCase()) {
      throw S3Errors.badDigest(resource);
    }

    // Seal the new revision + flip the current pointer (overwrite = new revision, D24), charging
    // the owner's quota ATOMICALLY: putFileRevision re-checks the actual size under the per-user
    // quota row lock and throws QuotaExceededError (rolling back — no revision, no inflated row) if
    // it would exceed the cap; on success it consumes this upload's reservation in the same tx.
    try {
      await deps.repo.putFileRevision({
        identifier,
        filename,
        sha256: sealed.sha256,
        md5: sealed.md5,
        sha1: sealed.sha1,
        size: BigInt(sealed.size),
        // The file's own metadata sent with it (rclone's rclone-mtime and rclone-update-track): it
        // reads them back from /metadata to know the file's time and that its upload has landed.
        ...(fileMeta ? { fileMeta } : {}),
        ...(quotaCtx
          ? { quota: { ...quotaCtx, reservedCharge: reservation.charge } }
          : {}),
        // Staff adding to someone else's item: recorded with the revision.
        editor: { userId: principal.userId ?? null, accessKey: principal.accessKey },
        // From the website's file editor: its name rules, checked again under the lock.
        ...(control.fileEditor ? { checkAdded: true } : {}),
      });
    } catch (err) {
      if (err instanceof QuotaExceededError) throw S3Errors.quotaExceeded(resource);
      throw err;
    }

    committed = true;
    reply.status(200).header('etag', `"${sealed.md5}"`).send();

    // Best-effort derive enqueue (CONTRACT §8, D24). This is an ORIGINAL upload (the ias3 surface
    // only ever commits originals — derivatives are produced BY the worker via repo.putFileRevision,
    // never through this route), so it is the single enqueue point. Fire-and-forget: enqueueDerive
    // swallows a Redis outage / missing queue so the 200 already sent above is never jeopardized
    // (mirrors viewDedup's degradation). No-op when the queue is unset (tests / derive disabled).
    await enqueueDerive(
      deps.deriveQueue,
      { identifier, filename, sha256: sealed.sha256 },
      req.server.log,
    );
  } finally {
    if (!committed) {
      // Release the staged reservation on ANY failure after it was taken (seal error, over-cap,
      // bad digest, over-quota). On SUCCESS the reservation was consumed inside putFileRevision's
      // transaction, so `committed` guards against a double-release that would under-count. Wrapped
      // so a release error cannot mask the original rejection propagating through this finally.
      if (owner != null && reservation.charge > 0n) {
        try {
          await deps.repo.releaseStorageReservation(owner, reservation.charge);
        } catch (err) {
          req.server.log.warn({ err, owner }, 'reservation release failed');
        }
      }
      // Reference-safe reclamation of a just-sealed-but-uncommitted blob (review #4). The seal runs
      // BEFORE the authoritative commit-time quota check, so a rejection AFTER sealing (bad digest,
      // over-cap on the actual size, or an over-quota race) would otherwise leave physical bytes the
      // owner was never charged for. putFileRevision rolled back (no revision references this blob),
      // so delete it ONLY when NO FileRevision references the content address — a deduped/already-
      // referenced blob (e.g. identical bytes an existing revision points at) is retained. A
      // best-effort cleanup: a failure is logged, never thrown (it must not mask the real error).
      if (sealed) {
        const sha256 = sealed.sha256;
        try {
          if (!(await deps.repo.isBlobReferenced(sha256))) {
            await deps.blobStore.delete(sha256);
          }
        } catch (err) {
          req.server.log.warn({ err, sha256 }, 'orphan blob reclaim failed');
        }
      }
    }
  }
}

async function getFileHandler(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
  const deps = req.server.deps;
  const auth = await optionalVerifiedAuth(req, deps);

  const params = req.params as Record<string, string>;
  const identifier = params.identifier!;
  const filename = normalizeKey(params['*'] ?? '');

  const item = await deps.repo.getItem(identifier);
  // Absent identifier → NoSuchBucket. An unauthorized / non-active read below throws the IDENTICAL
  // error so a private (or draft) item is INDISTINGUISHABLE from one that does not exist.
  if (!item) throw S3Errors.noSuchBucket(`/${identifier}`);
  // DARKENED item (moderation 451, D27): the bucket EXISTS but is legally unavailable → 451 (IA
  // S3-XML), never the bytes. Keyed on THIS item only — a sibling sharing its payload is unaffected.
  //   Visibility interaction (slice e): 451 is served only to a caller AUTHORIZED to read the item
  //   (`canReadItem`). A PUBLIC/UNLISTED darkened bucket → 451 to everyone (owner included). A PRIVATE
  //   darkened item → 451 to its OWNER / a privileged role (who are authorized to see it), while every
  //   other caller falls through to the NoSuchBucket gate below (indistinguishable from a missing
  //   bucket) — a 451 on a private identifier would otherwise leak its existence.
  if (isDarkened(item) && canReadItem(auth, item)) {
    throw S3Errors.unavailableForLegalReasons(`/${identifier}/${filename}`);
  }
  // Read authorization (slice e) + active-only. public/unlisted are readable by anyone (unlisted is
  // only hidden from search/CDX); a PRIVATE item's bytes are served ONLY to its owner or a privileged
  // role. An unauthorized caller — anonymous OR a DIFFERENT valid keypair — gets the SAME NoSuchBucket
  // 404 as an absent identifier, NOT a 403 AccessDenied: a 403-vs-404 split would be an exists-but-
  // private vs absent enumeration oracle. A draft / non-active item is likewise treated as
  // absent (parity with /metadata + /compress). This is the fix for the original bug where
  // ANY verified key could read ANYONE's private item, hardened to leak no existence either way.
  if (!canReadItem(auth, item) || item.state !== 'active') {
    throw S3Errors.noSuchBucket(`/${identifier}`);
  }
  // Access-restricted login-gate (archive.org `access-restricted-item`): a PUBLIC item whose BYTES
  // require a signed-in user. /download and /compress enforce this; ias3 GET previously did NOT, so an
  // anonymous S3-surface fetch bypassed the shipped login-gate. Mirror /download: an
  // authenticated principal (any valid LOW key) satisfies it; otherwise a valid scoped download token
  // bound to this identifier+filename is required. Refused with AccessDenied (403) — the item is PUBLIC
  // (listed, /details renders), so this discloses nothing private and lets the client prompt a sign-in.
  // Orthogonal to private visibility (slice e): the read gate above already authorized the read.
  // Per-file lock (native/lockedFiles.ts) — stricter, decided first, same rule as /download.
  const fileLocked = isFileLocked(item, filename);
  if (
    fileLocked &&
    !lockedFileAllowed(
      auth,
      item,
      { identifier, filename },
      (req.query as Record<string, unknown>).token,
      req.server.config.authSecret,
    )
  ) {
    throw S3Errors.accessDenied(`/${identifier}/${filename}`);
  }
  if (!fileLocked && auth == null && isRestrictedValue(item.metadata[ACCESS_RESTRICTED_KEY]?.[0])) {
    const query = req.query as Record<string, unknown>;
    const token = typeof query.token === 'string' ? query.token : '';
    const ok =
      token.length > 0 &&
      verifyDownloadToken(
        token,
        { identifier, filename },
        req.server.config.authSecret,
        Math.floor(Date.now() / 1000),
      );
    if (!ok) throw S3Errors.accessDenied(`/${identifier}/${filename}`);
  }
  const file = item.files.get(filename);
  const rev = file?.currentRevision;
  if (!rev) throw S3Errors.noSuchKey(`/${identifier}/${filename}`);

  const stat = await deps.blobStore.stat(rev.sha256);
  if (!stat) throw S3Errors.noSuchKey(`/${identifier}/${filename}`);

  reply
    // Type from the filename extension; the item `format` is an IA label, not a media type.
    .header('content-type', contentTypeForFilename(filename))
    .header('etag', `"${rev.md5}"`)
    .header('accept-ranges', 'bytes');

  const range = parseRange(req.raw.headers['range'], stat.size);

  // HEAD: headers only — never open (and drain) the blob for a bodiless response. Empty stream
  // payload so Fastify's auto-HEAD hook keeps our content-length (see routes/download.ts).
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

  if (range) {
    const stream = await deps.blobStore.getRange(rev.sha256, range.start, range.end);
    return reply
      .status(206)
      .header('content-range', `bytes ${range.start}-${range.end}/${stat.size}`)
      .header('content-length', String(range.end - range.start + 1))
      .send(stream);
  }

  const stream = await deps.blobStore.get(rev.sha256);
  return reply.status(200).header('content-length', String(stat.size)).send(stream);
}

async function deleteHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const deps = req.server.deps;
  const principal = await requireVerifiedAuth(req, deps);
  // Per-keypair write limit, counted only on this VERIFIED request (slice f, review #1).
  enforceWriteRateLimit(req.server.writeRateLimiter, principal.accessKey);

  const params = req.params as Record<string, string>;
  const identifier = params.identifier!;
  const filename = normalizeKey(params['*'] ?? '');
  const control = parseIas3ControlHeaders(req.raw.headers);

  // System sidecars cannot be deleted (matrix §2.2, [IA-docs]).
  if (isSystemFile(identifier, filename)) {
    throw S3Errors.accessDenied(`/${identifier}/${filename}`);
  }

  // Ownership authorization BEFORE the delete (addendum §SESSION-01): only the owner or a
  // privileged role may delete an existing item's file. An absent item falls through to the
  // NoSuchKey path below (non-disclosing, unchanged).
  const item = await deps.repo.getItem(identifier);
  if (item && !keypairCanMutateItem(principal, item)) {
    throw S3Errors.accessDenied(`/${identifier}/${filename}`);
  }
  // WRITE FREEZE (#6): deleting a file from a DARKENED item is a mutation — 451 it. Authoritative
  // freeze is re-asserted under the item-row lock inside deleteFile (a delete racing an uphold cannot
  // commit). The moderator REVERT (which un-darkens) is the only path allowed to mutate a darkened item.
  if (item && isDarkened(item)) {
    throw S3Errors.unavailableForLegalReasons(`/${identifier}/${filename}`);
  }

  // No item, no file: answered here, so an item someone else creates a moment later is not touched.
  if (!item) throw S3Errors.noSuchKey(`/${identifier}/${filename}`);
  // Still the same owner when the delete runs (an item moved to another account meanwhile is
  // refused), and staff deleting from someone else's item is recorded with the delete.
  const existed = await deps.repo.deleteFile(identifier, filename, control.cascadeDelete, {
    onlyIfOwnedBy: item.createdById ?? null,
    editor: { userId: principal.userId ?? null, accessKey: principal.accessKey },
  });
  if (!existed) throw S3Errors.noSuchKey(`/${identifier}/${filename}`);
  reply.status(200).send();
}

// --- Auth helpers ----------------------------------------------------------

async function requireVerifiedAuth(req: FastifyRequest, deps: AppDeps): Promise<VerifiedKeypair> {
  const creds = parseLowAuthorization(firstHeaderValue(req.raw.headers['authorization']));
  if (!creds) throw S3Errors.accessDenied(resourceOf(req));
  const result = await deps.keypairVerifier.verify(creds.accessKey, creds.secretKey);
  if (!result.ok) throw authError(result.reason, resourceOf(req));
  // Email-verified gating of privileged actions (slice f). Keypair issuance already fires only on
  // the email-verified event, so an unverified user normally has no key at all; this is defense in
  // depth for an operator-seeded key or a since-unverified account. `emailVerified === false` is
  // rejected cleanly (S3-XML AccessDenied, not a 500). `undefined` (the in-memory double / a legacy
  // key with no user record) is treated as not-gated so the wire contract keeps running.
  if (result.keypair.emailVerified === false) throw S3Errors.accessDenied(resourceOf(req));
  return result.keypair;
}

async function optionalVerifiedAuth(
  req: FastifyRequest,
  deps: AppDeps,
): Promise<VerifiedKeypair | null> {
  const header = firstHeaderValue(req.raw.headers['authorization']);
  if (!header) return null;
  const creds = parseLowAuthorization(header);
  if (!creds) throw S3Errors.accessDenied(resourceOf(req));
  const result = await deps.keypairVerifier.verify(creds.accessKey, creds.secretKey);
  if (!result.ok) throw authError(result.reason, resourceOf(req));
  return result.keypair;
}

function authError(reason: 'unknown_key' | 'bad_secret' | 'revoked', resource: string): S3Error {
  switch (reason) {
    case 'unknown_key':
      return S3Errors.invalidAccessKeyId(resource);
    case 'bad_secret':
      return S3Errors.signatureDoesNotMatch(resource);
    case 'revoked':
      return S3Errors.accessDenied(resource);
  }
}

// --- Misc helpers ----------------------------------------------------------

/**
 * Decode + enum-validate the dedicated `x-archive-visibility` header (addendum §SESSION-03).
 * Absent → undefined, which `ensureItem` reads as "keep the create default (public) / leave an
 * existing item's visibility untouched". A bogus value is an IA 400 (InvalidArgument) thrown
 * BEFORE the ownership check and any write, so a rejected request leaves no partial state.
 */
function resolveVisibility(req: FastifyRequest, resource: string): Visibility | undefined {
  const res = parseVisibilityHeader(req.raw.headers);
  if (res.kind === 'invalid') {
    throw S3Errors.invalidArgument(
      resource,
      `Invalid x-archive-visibility '${res.raw}' (expected public, unlisted, or private).`,
    );
  }
  return res.kind === 'valid' ? res.visibility : undefined;
}

/**
 * The archive's own rule on which visibilities may be chosen (`IA_ITEM_VISIBILITY`, core
 * visibility-policy). A NEW item gets the asked-for one if allowed, else is refused; with nothing
 * asked it gets the archive's default (the first allowed). An EXISTING item keeps what it has when
 * nothing is asked, may be re-sent its current visibility, and may only be CHANGED to an allowed
 * one. Applies to everyone, staff included.
 */
function permittedVisibility(
  asked: Visibility | undefined,
  existing: { visibility: Visibility } | null | undefined,
  resource: string,
): Visibility | undefined {
  if (asked === undefined) return existing ? undefined : defaultVisibility();
  if (isVisibilityAllowed(asked) || existing?.visibility === asked) return asked;
  throw S3Errors.invalidArgument(
    resource,
    `This archive does not allow ${asked} items (allowed: ${allowedVisibilities().join(', ')}).`,
  );
}

/**
 * Collection membership for a write (native/collections.ts). The collections a request names must
 * be ones this account may add to — its own, or a community collection (staff: any) — else the
 * whole request is refused before anything is written. A NEW item that names none goes into the
 * community collection for its kind; an existing item's collections are left as they are.
 */
async function collectionChecked(
  repo: ItemRepository,
  principal: VerifiedKeypair,
  metadata: MetadataMap,
  existing: StoredItem | null | undefined,
  resource: string,
): Promise<MetadataMap> {
  const refused = await refusedCollections(
    repo,
    principal,
    metadata['collection'],
    existing?.metadata['collection'],
  );
  if (refused.length) {
    throw new S3Error(403, 'AccessDenied', refusedCollectionMessage(refused), resource);
  }
  if (existing) return metadata;
  const filed = withDefaultCollection(metadata);
  if (filed === metadata) return metadata;
  // Only file into a community collection that is the archive's own. If its name was taken by
  // something else before these collections existed, the upload simply goes into none.
  const home = await repo.getItem(filed['collection']![0]!);
  return home?.mediatype === 'collection' && home.createdById == null ? filed : metadata;
}

/**
 * Visibility is a first-class item COLUMN, never a metadata row (addendum §SESSION-03). The `ia`
 * client could carry a stray `x-archive-meta{NN}-visibility`, which decodes to a `visibility`
 * metadata key; drop it here so it cannot pollute `metadata_field`. The dedicated
 * `x-archive-visibility` header is the ONLY path that sets the column.
 */
function dropVisibilityMetadata(metadata: MetadataMap): void {
  delete metadata['visibility'];
}

function requireValidIdentifier(identifier: string | undefined, forCreate: boolean): string {
  if (!identifier || !IdentifierSchema.safeParse(identifier).success) {
    throw S3Errors.invalidUri(`/${identifier ?? ''}`);
  }
  if (forCreate && RESERVED_IDENTIFIERS.has(identifier.toLowerCase())) {
    throw S3Errors.accessDenied(`/${identifier}`);
  }
  return identifier;
}

/** Strip a leading slash; collapse OS separators already handled by the client/router. */
function normalizeKey(key: string): string {
  return key.replace(/^\/+/, '');
}

function isSystemFile(identifier: string, filename: string): boolean {
  return (
    filename === `${identifier}_meta.xml` ||
    filename === `${identifier}_files.xml` ||
    filename.endsWith('_meta.xml') ||
    filename.endsWith('_files.xml')
  );
}

function resourceOf(req: FastifyRequest): string {
  return new URL(req.url, 'http://s3.us.archive.org').pathname;
}

function firstHeaderValue(v: string | string[] | undefined): string | undefined {
  if (v === undefined) return undefined;
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Parse the declared `Content-Length` to a non-negative bigint, or null when absent/unparseable
 * (e.g. chunked transfer-encoding). The value is ADVISORY for quota (a client may omit or
 * under-declare it): it only enables an EARLY reject, never a bypass — the authoritative checks run
 * against the actual sealed size (§SESSION-04).
 */
function parseContentLength(v: string | string[] | undefined): bigint | null {
  const raw = firstHeaderValue(v);
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return null;
  return BigInt(raw.trim());
}

function asReadable(body: unknown): Readable {
  if (body instanceof Readable) return body;
  // Fallbacks for a body a content-type parser buffered (string/Buffer) or an empty upload
  // (Content-Length: 0 → undefined). The ias3 PUT content-type parsers stream, so the
  // common path is the Readable branch above.
  if (Buffer.isBuffer(body)) return Readable.from(body);
  if (body instanceof Uint8Array) return Readable.from(Buffer.from(body));
  if (typeof body === 'string') return Readable.from(Buffer.from(body, 'utf8'));
  return Readable.from(Buffer.alloc(0));
}

async function drain(body: unknown): Promise<void> {
  if (body instanceof Readable) {
    for await (const _chunk of body) {
      // discard
    }
  }
}

interface ByteRange {
  start: number;
  end: number;
}

/** Parse a single `bytes=start-end` / `bytes=start-` range. Returns null when absent/invalid. */
function parseRange(header: string | string[] | undefined, size: number): ByteRange | null {
  const h = firstHeaderValue(header);
  if (!h) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m) return null;
  const startRaw = m[1]!;
  const endRaw = m[2]!;
  if (startRaw === '' && endRaw === '') return null;

  let start: number;
  let end: number;
  if (startRaw === '') {
    // suffix range: last N bytes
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
