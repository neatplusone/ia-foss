import { createReadStream, promises as fs } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import {
  defaultVisibility,
  isVisibilityAllowed,
  scrubMetadataEmails,
  type MediaType,
  type MetadataMap,
  type Visibility,
} from '@ia-foss/core';
import type { BlobStore, SealedBlob } from '../storage/blobStore.js';
import { holdPartial, partialPath, partialSize } from './partialDownloads.js';
import { ItemNotOwnedError, QuotaExceededError, type EnsureItemInput, type ItemRepository } from '../repo/types.js';
import { cleanFileMeta, type FileMeta } from '../repo/fileMeta.js';

/**
 * `import-ia` — operator-side import of ONE archive.org item into this ITEMS instance
 * (the ITEMS analog of the planned WEB `import-wayback`). Pulls an item's public
 * `/metadata` JSON from archive.org, maps it to our item/metadata/file model (CONTRACT
 * §6), and streams each file's bytes into the content-addressed blob store + repo
 * revisions (CONTRACT §6.2/§8.4), preserving each file's `original|derivative` source.
 *
 * This is deliberately archive.org-specific and more opinionated than the generic
 * instance-to-instance `remote-items.ts`: it hard-pins the source host to archive.org
 * (SSRF guard), drops archive.org-internal/PII metadata keys that don't apply to a
 * self-hosted instance, and skips the item's IA-generated catalog sidecars (our engine
 * regenerates `_meta.xml`/`_files.xml` from its own rows — §6.3).
 *
 * Four pure/injectable pieces so the whole pipeline is unit-testable WITHOUT touching
 * archive.org or a DB:
 *   - fetchIaMetadata(id, {fetchImpl?}) — GET archive.org/metadata/{id}, parse, 404/empty guard.
 *   - mapIaMetadata(iaMeta)            — archive.org metadata block → OUR {identifier, mediatype,
 *                                        visibility, metadata} (lossless multivalued; denylist drop).
 *   - planImport(iaMeta, {originalsOnly}) — the file list to import (download URLs + sources + sizes).
 *   - runImport(plan, deps, opts)      — stream bytes → blob store + repo revisions (dryRun = no I/O).
 *
 * Testing/ops rules honored here: a GENERIC User-Agent (never an account/email/token), and
 * byte GETs ONLY from archive.org / *.archive.org hosts, every path component encoded.
 */

// ---------------------------------------------------------------------------
// Wire shapes (what we READ from archive.org /metadata)
// ---------------------------------------------------------------------------

/** One entry of archive.org `/metadata` `files[]`. Byte sizes are STRINGS (CONTRACT §1). */
export interface IaFile {
  name: string;
  /** archive.org marks each file `original` | `derivative` | `metadata`. */
  source?: string;
  size?: string;
  md5?: string;
  sha1?: string;
  crc32?: string;
  format?: string;
  mtime?: string;
  /** Present on derivatives: the source file they were derived from. */
  original?: string;
  [k: string]: unknown;
}

/**
 * Parsed archive.org `/metadata` document (the load-bearing parts). The archive.org shape is
 * `{ metadata: {...}, files: [...], server, dir, d1, d2, item_size, ... }`.
 */
export interface IaMetadata {
  identifier: string;
  /** The raw archive.org metadata block (scalar OR array values — normalized by mapIaMetadata). */
  metadata: Record<string, unknown>;
  files: IaFile[];
  server?: string;
  dir?: string;
  itemSize?: string;
}

/** OUR mapped item identity + metadata (output of mapIaMetadata). */
export interface MappedItem {
  identifier: string;
  mediatype: MediaType;
  visibility: Visibility;
  metadata: MetadataMap;
}

/** Options for mapping an archive.org metadata block to our model. */
export interface MapIaMetadataOptions {
  /**
   * Redact bare email-address metadata values (PII) — default TRUE. archive.org leaks the uploader's
   * account email in item metadata; even with the `uploader`/`curation` denylist below, a stray email
   * in any other key (a mirrored `uploader` under a custom key, a contributor line, …) is scrubbed so
   * `/metadata` and a future `_meta.xml` never serve it. An operator can disable it (false) to import
   * metadata verbatim, but the privacy-protective default is on.
   */
  scrubEmails?: boolean;
}

/** One file selected for import (output of planImport). */
export interface PlannedFile {
  name: string;
  source: 'original' | 'derivative';
  /** Advertised byte size as a STRING (CONTRACT §1), or undefined when the source omits it. */
  size?: string;
  md5?: string;
  sha1?: string;
  format?: string;
  /** When archive.org says the file was last changed (unix seconds, as a STRING), if it says. */
  mtime?: string;
  /**
   * What archive.org says about the file beyond its bytes (track title, number, length, picture
   * size, ...): only the allow-listed keys, each a short string. Absent when it says none of them.
   */
  fileMeta?: FileMeta;
  /** `https://archive.org/download/{enc id}/{enc name}` — each path segment encoded. */
  downloadUrl: string;
}

/** The full import plan: the mapped item (identity + metadata) + the files to import. */
export interface ImportPlan {
  mapped: MappedItem;
  files: PlannedFile[];
  /** Σ advertised sizes of planned files, as a decimal STRING (sizes exceed 2^53 — CONTRACT §1). */
  totalBytes: string;
}

export type FetchFn = typeof fetch;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** The archive.org item does not exist / is not anonymously visible (IA returns `{}`). */
export class IaItemNotFoundError extends Error {
  constructor(public readonly identifier: string) {
    super(`archive.org item not found or not public: ${identifier}`);
    this.name = 'IaItemNotFoundError';
  }
}

/** A request failed after exhausting retries. */
export class IaRequestError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'IaRequestError';
  }
}

/** archive.org kept answering "slow down" (429/503) for longer than the import is willing to wait. */
export class IaRateLimitedError extends IaRequestError {
  constructor(message: string, status?: number) {
    super(message, status);
    this.name = 'IaRateLimitedError';
  }
}

/** A URL resolved to a host outside archive.org — refused (SSRF guard). */
export class SsrfBlockedError extends Error {
  constructor(public readonly url: string) {
    super(`refusing to fetch a non-archive.org host: ${url}`);
    this.name = 'SsrfBlockedError';
  }
}

// ---------------------------------------------------------------------------
// Constants / policy
// ---------------------------------------------------------------------------

/** The ONLY identity we ever send — never a user/account/email/token. */
export const USER_AGENT = 'ia-foss-importer/0.1';

/** archive.org metadata/download host. The SSRF guard also admits `*.archive.org` data nodes. */
export const ARCHIVE_ORG_BASE = 'https://archive.org';

/**
 * archive.org-internal / account-identity / PII metadata keys that do NOT apply to a self-hosted
 * instance and are dropped by mapIaMetadata. Everything else is preserved losslessly (CONTRACT
 * §6.3 metadata is lossless + multivalued), so descriptive/catalog keys (subject, collection,
 * creator, date, licenseurl, language, runtime, …) all survive.
 *
 *  - uploader / updater / updatedate : IA account identities + per-edit audit (often emails = PII);
 *                                      our ownership model is `items.item.createdById`, not metadata.
 *  - curation                        : IA moderation audit log (carries a staff email).
 *  - scanner                         : IA ingestion-tool marker.
 *  - backup_location                 : IA storage-node pointer.
 *  - external_metadata_update / filesxml : IA catalog bookkeeping timestamps.
 */
const DROP_KEYS = new Set([
  'uploader',
  'updater',
  'updatedate',
  'curation',
  'scanner',
  'backup_location',
  'external_metadata_update',
  'filesxml',
]);

/** True for a metadata key {@link mapIaMetadata} never keeps (see DROP_KEYS). */
export function isDroppedMetadataKey(key: string): boolean {
  return DROP_KEYS.has(key);
}

/** Our mediatype enum (CONTRACT §6.1). */
const MEDIATYPES = new Set<MediaType>([
  'texts',
  'movies',
  'audio',
  'image',
  'software',
  'data',
  'web',
  'collection',
]);

/** archive.org mediatype aliases we can map onto our enum; everything else → `data`. */
const MEDIATYPE_ALIASES: Record<string, MediaType> = {
  etree: 'audio', // live-music collection; its items are audio
};

// ---------------------------------------------------------------------------
// SSRF guard + URL encoding
// ---------------------------------------------------------------------------

/** True for `archive.org` and any `*.archive.org` subdomain (the data nodes), over https only. */
export function isArchiveOrgUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  return host === 'archive.org' || host.endsWith('.archive.org');
}

/** Throw unless `url` is an archive.org host (the single SSRF chokepoint for every outbound GET). */
export function assertArchiveOrgUrl(url: string): void {
  if (!isArchiveOrgUrl(url)) throw new SsrfBlockedError(url);
}

/** `https://archive.org/download/{enc id}/{enc name}` — identifier + each path segment encoded. */
export function downloadUrl(identifier: string, name: string): string {
  const encName = name
    .split('/')
    .filter((s) => s !== '')
    .map(encodeURIComponent)
    .join('/');
  return `${ARCHIVE_ORG_BASE}/download/${encodeURIComponent(identifier)}/${encName}`;
}

// ---------------------------------------------------------------------------
// fetchIaMetadata
// ---------------------------------------------------------------------------

export interface FetchIaMetadataOptions {
  fetchImpl?: FetchFn;
  /** Base URL for /metadata; defaults to archive.org. Must pass the SSRF guard. */
  baseUrl?: string;
  /** Injectable sleep (tests pass a no-op to skip real backoff). */
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  retryBaseMs?: number;
  /** Stops the request (and the reading of its answer) when aborted. */
  signal?: AbortSignal;
  /** Deadline for the whole description, retries included. Default 3 minutes. */
  timeoutMs?: number;
  /**
   * How long to keep waiting while archive.org answers "slow down" (429/503) before giving up
   * with IaRateLimitedError. Default 150 s, inside the deadline above.
   */
  patienceMs?: number;
}

/**
 * GET `{base}/metadata/{encodeURIComponent(identifier)}` and parse the archive.org document.
 * Rejects non-archive.org hosts (SSRF), retries 429/5xx honoring `Retry-After`, and throws
 * IaItemNotFoundError on a 404 or an empty (`{}`) body (IA's shape for absent/not-public items).
 */
export async function fetchIaMetadata(
  identifier: string,
  options: FetchIaMetadataOptions = {},
): Promise<IaMetadata> {
  const base = (options.baseUrl ?? ARCHIVE_ORG_BASE).replace(/\/+$/, '');
  const url = `${base}/metadata/${encodeURIComponent(identifier)}`;
  assertArchiveOrgUrl(url);

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (!fetchImpl) throw new Error('no fetch available; pass options.fetchImpl');

  // A description that trickles in must not hold up everything queued behind it.
  const signal = AbortSignal.any([
    ...(options.signal ? [options.signal] : []),
    AbortSignal.timeout(options.timeoutMs ?? 180_000),
  ]);
  let res: Response;
  try {
    const sleep = options.sleep ?? defaultSleep;
    res = await fetchWithRetry(url, {
      fetchImpl,
      sleep,
      maxRetries: options.maxRetries ?? 3,
      retryBaseMs: options.retryBaseMs ?? 500,
      signal,
      pace: new Pace({ sleep, patienceMs: options.patienceMs ?? 150_000 }),
    });
  } catch (err) {
    // A 404 means the item doesn't exist / isn't public — the same condition as an empty body.
    if (err instanceof IaRequestError && err.status === 404) throw new IaItemNotFoundError(identifier);
    throw err;
  }

  const body = JSON.parse(await readTextCapped(res, MAX_METADATA_BYTES)) as Record<string, unknown>;
  const rawMeta = body.metadata as Record<string, unknown> | undefined;
  const rawFiles = body.files as unknown[] | undefined;
  // IA returns `{}` (or no metadata + no files) for an absent / anon-invisible item.
  if (!rawMeta && !(Array.isArray(rawFiles) && rawFiles.length > 0)) {
    throw new IaItemNotFoundError(identifier);
  }

  const files = Array.isArray(rawFiles) ? rawFiles.map(toIaFile) : [];
  const metaIdentifier = firstString(rawMeta?.['identifier']) ?? identifier;
  return {
    identifier: metaIdentifier,
    metadata: rawMeta ?? {},
    files,
    server: firstString(body.server),
    dir: firstString(body.dir),
    itemSize: body.item_size != null ? String(body.item_size) : undefined,
  };
}

// ---------------------------------------------------------------------------
// mapIaMetadata — archive.org metadata block → OUR model
// ---------------------------------------------------------------------------

/**
 * Map an archive.org metadata block to our item identity + MetadataMap.
 *
 * Decisions (documented):
 *   - `identifier` and `mediatype` are extracted to the OUR-model top level and NOT re-emitted as
 *     metadata rows (identifier is the PK; mediatype is a first-class Item column — CONTRACT §6.1,
 *     mirrored by prisma.ts which never stores them as metadata_field).
 *   - `mediatype` is validated against our enum; archive.org aliases (`etree`→audio) are mapped;
 *     an unknown/missing value falls back to `data`.
 *   - `visibility` is always `public` — an operator-imported archive.org item is public on our
 *     instance; our visibility lives in a column, never a metadata row.
 *   - Every OTHER key is preserved LOSSLESSLY and MULTIVALUED (CONTRACT §6.3): a scalar becomes a
 *     one-element array, an array stays an ordered array (subject[], collection[], creator[], …),
 *     numbers are stringified. The small DROP_KEYS denylist removes archive.org-internal /
 *     account-identity / PII keys that don't apply here (see DROP_KEYS).
 *   - Dates (`publicdate`/`addeddate`/`date`), `title`, `description`, `licenseurl`, `language`, etc.
 *     are ordinary preserved keys — nothing special needed beyond NOT being in DROP_KEYS.
 */
export function mapIaMetadata(iaMeta: IaMetadata, options: MapIaMetadataOptions = {}): MappedItem {
  const raw = iaMeta.metadata ?? {};
  const identifier = firstString(raw['identifier']) ?? iaMeta.identifier;

  let metadata: MetadataMap = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'identifier' || key === 'mediatype') continue; // top-level, not metadata rows
    if (DROP_KEYS.has(key)) continue; // archive.org-internal / PII
    const values = toStringArray(value);
    if (values.length > 0) metadata[key] = values;
  }

  // PII scrub (default on): the DROP_KEYS denylist above removes the KNOWN account-identity keys
  // (uploader/updater/curation), but archive.org can also leave a bare email in any other key. Drop
  // any remaining value that is exactly an email address so `/metadata` (and a future `_meta.xml`)
  // never serves one. Centralized in @ia-foss/core so the exporter reuses the same definition.
  if (options.scrubEmails ?? true) {
    metadata = scrubMetadataEmails(metadata).metadata;
  }

  return {
    identifier,
    mediatype: pickMediatype(firstString(raw['mediatype'])),
    visibility: 'public',
    metadata,
  };
}

/** The visibility asked for where this archive allows it, else the archive's default. */
export function allowedOrDefault(v: Visibility): Visibility {
  return isVisibilityAllowed(v) ? v : defaultVisibility();
}

function pickMediatype(value: string | undefined): MediaType {
  if (!value) return 'data';
  const v = value.toLowerCase();
  if (MEDIATYPES.has(v as MediaType)) return v as MediaType;
  if (MEDIATYPE_ALIASES[v]) return MEDIATYPE_ALIASES[v];
  return 'data';
}

// ---------------------------------------------------------------------------
// planImport — the file list to import
// ---------------------------------------------------------------------------

export interface PlanImportOptions {
  /** Import only archive.org `source==='original'` files (skip derivatives). Default false (all). */
  originalsOnly?: boolean;
  /** Redact bare email-address metadata values (PII). Default TRUE (see MapIaMetadataOptions). */
  scrubEmails?: boolean;
}

/**
 * Build the import plan from an archive.org `/metadata` document: the mapped item (via
 * mapIaMetadata) plus the list of files to import, each with a per-segment-encoded archive.org
 * download URL.
 *
 * File selection + source mapping (documented):
 *   - The item's IA-generated catalog SIDECARS are skipped — `{id}_meta.xml`, `{id}_files.xml`,
 *     `{id}_meta.sqlite`, `{id}_reviews.xml`, `{id}_archive.torrent`. Our ITEMS engine regenerates
 *     `_meta.xml`/`_files.xml` from its own rows (CONTRACT §6.3) and the sqlite/reviews/torrent are
 *     IA-catalog artifacts, so importing them as literal files would duplicate/conflict.
 *   - Any file whose archive.org `source` is `metadata` is skipped too (a catalog artifact), as a
 *     backstop for sidecars that aren't name-matched.
 *   - Remaining archive.org sources map to OUR enum: `original`→'original', `derivative`→'derivative',
 *     anything else (missing/unknown) → 'derivative' (the conservative default — never silently an
 *     original). `originalsOnly` then keeps only `source==='original'`.
 */
export function planImport(iaMeta: IaMetadata, options: PlanImportOptions = {}): ImportPlan {
  const mapped = mapIaMetadata(iaMeta, { scrubEmails: options.scrubEmails ?? true });
  const originalsOnly = options.originalsOnly ?? false;

  const files: PlannedFile[] = [];
  let total = 0n;
  for (const f of iaMeta.files) {
    if (!f.name) continue;
    // A name with "." or ".." in its path would be resolved to somewhere outside the item.
    if (f.name.split('/').some((part) => part === '.' || part === '..')) continue;
    if (isGeneratedSidecar(mapped.identifier, f.name)) continue;
    if (f.source === 'metadata') continue; // IA catalog artifact
    const source = mapSource(f.source);
    if (originalsOnly && source !== 'original') continue;

    const planned: PlannedFile = {
      name: f.name,
      source,
      downloadUrl: downloadUrl(mapped.identifier, f.name),
    };
    if (f.size != null) planned.size = String(f.size);
    const md5 = firstString(f.md5);
    if (md5) planned.md5 = md5.toLowerCase();
    const sha1 = firstString(f.sha1);
    if (sha1) planned.sha1 = sha1.toLowerCase();
    const format = firstString(f.format);
    if (format) planned.format = format;
    const mtime = firstString(f.mtime);
    if (mtime) planned.mtime = mtime;
    // Cleaned here as well as on the way in, so a plan made from any metadata document is held to it.
    const fileMeta = cleanFileMeta(f);
    if (fileMeta) planned.fileMeta = fileMeta;
    files.push(planned);

    const n = planned.size ? Number.parseInt(planned.size, 10) : 0;
    if (Number.isFinite(n) && n > 0) total += BigInt(n);
  }

  return { mapped, files, totalBytes: total.toString() };
}

/** archive.org `source` → OUR FileSource; metadata/other → 'derivative' (never a silent original). */
function mapSource(source: string | undefined): 'original' | 'derivative' {
  return source === 'original' ? 'original' : 'derivative';
}

/** The item's own IA-generated catalog serializations, which our engine regenerates. */
function isGeneratedSidecar(identifier: string, name: string): boolean {
  const suffixes = ['_meta.xml', '_files.xml', '_meta.sqlite', '_reviews.xml', '_archive.torrent'];
  return suffixes.some((s) => name === `${identifier}${s}`);
}

// ---------------------------------------------------------------------------
// runImport — stream bytes → blob store + repo revisions
// ---------------------------------------------------------------------------

export interface RunImportDeps {
  repo: ItemRepository;
  blobStore: BlobStore;
}

export interface RunImportOptions {
  /** Do everything EXCEPT byte GETs + writes: no ensureItem, no blob writes, no revisions. */
  dryRun?: boolean;
  /** Injectable fetch for byte downloads (tests pass an in-memory fake; default global fetch). */
  fetchImpl?: FetchFn;
  /** Bounded file-fetch concurrency (default 2 — politeness). */
  concurrency?: number;
  /** Skip any file larger than this many bytes (advertised size pre-check + streaming cap). */
  maxBytesPerFile?: number;
  /** Max attempts per byte GET on 429/5xx (default 4). */
  maxRetries?: number;
  retryBaseMs?: number;
  /** Injectable sleep (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
  /** Called as each file settles (live per-file progress for the CLI). */
  onOutcome?: (outcome: FileOutcome) => void;
  /** Who the item belongs to when this import CREATES it (never changes an existing owner). */
  createdById?: string;
  /** Visibility when this import CREATES the item (an existing item keeps its own). */
  visibility?: Visibility;
  /** Charge the imported bytes to this account's storage limit (cap 0 = no limit). */
  quota?: { userId: string; cap: number };
  /** Asked before each file: true = stop here (files already copied are kept). */
  shouldStop?: () => boolean;
  /**
   * The item must be new or belong to this account — checked when the import RUNS, because an
   * item of that name may have been created by someone else since the import was asked for.
   */
  mustBeOwnedBy?: string;
  /** Aborts requests and downloads in progress (stopping an import, shutting down). */
  signal?: AbortSignal;
  /** Give up on one file after this long. Unset: no deadline (a trickle is caught by `slowMinBytes`). */
  fileTimeoutMs?: number;
  /**
   * A download that receives nothing at all for this long is cut and started again (twice at
   * most): a connection that has gone quiet would otherwise hold its place until the file's whole
   * deadline. Default 2 minutes.
   */
  stallMs?: number;
  /**
   * A download that brings fewer than `slowMinBytes` in any `slowWindowMs` is cut and started again
   * like a quiet one (from where it stopped, when it is kept in parts): one that only trickles must
   * not hold its place for ever, while one that is slow but moving is never cut. Defaults: 1 MiB
   * in 15 minutes.
   */
  slowWindowMs?: number;
  slowMinBytes?: number;
  /** Bytes arriving for a file in progress: +n as they come, the same amount back when it ends. */
  onBytes?: (delta: number, name: string) => void;
  /**
   * Where downloads in progress are kept (see partialDownloads.ts). With it, a file that was cut
   * off carries on from the byte it stopped at; without it every try starts from the first byte.
   * Only files archive.org gives a checksum for are carried on: nothing else says the copy there
   * is still the same one.
   */
  partialDir?: string;
  /** A file carries on from a part already here: `bytes` of it (they are also counted by `onBytes`). */
  onResumed?: (bytes: number, name: string) => void;
  /** How much of a file is in its part on disk right now (0 when the part was started over). */
  onPartial?: (name: string, onDisk: number) => void;
  /**
   * How long the import keeps waiting, in total and without a single download getting through,
   * while archive.org answers "slow down" (429/503). Past that the files still to fetch are
   * reported as not fetched (`rateLimited`) instead of being asked for. Default 1 hour.
   */
  patienceMs?: number;
  /** First wait after a "slow down" that names none (it doubles while they keep coming). Default 5 s. */
  slowDownBaseMs?: number;
  /** Called when archive.org asks to slow down and the whole import waits `waitMs`. */
  onSlowDown?: (waitMs: number) => void;
}

/** The item exists here and belongs to someone else. */
async function ensureOwned(repo: ItemRepository, identifier: string, input: EnsureItemInput): Promise<void> {
  try {
    await repo.ensureItem(input);
  } catch (err) {
    if (err instanceof ItemNotOwnedError) throw new NotYourItemError(identifier);
    throw err;
  }
}

export class NotYourItemError extends Error {
  constructor(public readonly identifier: string) {
    super(`an item named ${identifier} already exists here and belongs to someone else`);
    this.name = 'NotYourItemError';
  }
}

/** Most files one import will take, and the largest description document it will read. */
export const MAX_IMPORT_FILES = 20_000;
export const MAX_METADATA_BYTES = 32 * 1024 * 1024;
/** Longest wait between retries after a failure, and after a "slow down", whatever archive.org asks for. */
const MAX_RETRY_WAIT_MS = 120_000;
const MAX_SLOW_DOWN_WAIT_MS = 15 * 60_000;
/** After a "slow down", requests are spaced out by up to this much until downloads flow again. */
const MAX_GAP_MS = 30_000;
const MAX_REDIRECTS = 5;

export type FileStatus =
  | 'planned' // dry-run: what a real run WOULD download
  | 'imported'
  | 'unverified-imported' // stored, but the source advertised no md5/sha1 to check against
  | 'skipped' // already present with a matching digest + backing bytes (idempotent re-import)
  | 'skipped-too-large'
  | 'rejected' // md5/sha1 mismatch — no revision created
  | 'errored'; // fetch/stage failed — recorded, not thrown

export interface FileOutcome {
  name: string;
  source: 'original' | 'derivative';
  status: FileStatus;
  size?: number;
  revision?: number;
  reason?: string;
  /** Not fetched because archive.org kept asking to slow down (fetching again later will get it). */
  rateLimited?: boolean;
  /** The answer archive.org gave when the download was refused (404, 403, 500, …). */
  httpStatus?: number;
  expected?: { md5?: string; sha1?: string };
  actual?: { md5: string; sha1: string; sha256: string };
}

export interface ImportResult {
  identifier: string;
  dryRun: boolean;
  files: FileOutcome[];
  filesImported: number;
  filesSkipped: number;
  filesRejected: number;
  filesErrored: number;
  /** Σ advertised sizes of planned files (what a real run would download), decimal string. */
  totalBytesPlanned: string;
  /** Σ sizes of files actually written this run (0 on dry-run), decimal string. */
  totalBytesImported: string;
  /** archive.org asked to slow down for so long that the import stopped asking (see `patienceMs`). */
  gaveUpRateLimited: boolean;
}

/**
 * Execute an import plan: create/merge the item + stream each file's bytes into the content-addressed
 * blob store and a repo revision, preserving each file's `source` (CONTRACT §6.2/§8.4). Politeness:
 * bounded concurrency (default 2) and 5xx backoff, capped. Being told to slow down (429/503) makes
 * the WHOLE import wait (`Retry-After` honoured, the wait doubling while it keeps happening) and
 * does not use up a file's attempts, so a rate limit makes an import slower, not incomplete; only
 * after `patienceMs` of waiting with nothing getting through are the remaining files reported as
 * not fetched (`rateLimited`). Integrity: md5
 * (and sha1) verified against the advertised digest; a mismatch is REJECTED (no revision). Idempotent:
 * a re-import merges metadata and skips files already present whose digest matches AND whose bytes are
 * actually in the store (so a DB restored without its blobs is repaired, not falsely "skipped").
 *
 * `dryRun` performs NO byte GETs and NO writes (not even ensureItem): it returns the plan as
 * `planned` outcomes + totals, so the operator sees the file count and total bytes a real run would
 * download before authorizing it. A per-file fetch/stage failure becomes an `errored` outcome rather
 * than aborting the batch.
 */
export async function runImport(
  plan: ImportPlan,
  deps: RunImportDeps,
  options: RunImportOptions = {},
): Promise<ImportResult> {
  const { mapped, files } = plan;
  const dryRun = options.dryRun ?? false;

  if (dryRun) {
    const outcomes: FileOutcome[] = files.map((f) => ({
      name: f.name,
      source: f.source,
      status: 'planned',
      ...(f.size != null ? { size: Number.parseInt(f.size, 10) || 0 } : {}),
    }));
    return summarize(mapped.identifier, true, outcomes, plan.totalBytes);
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (!fetchImpl) throw new Error('no fetch available; pass options.fetchImpl');

  // Create/merge the item first, with provenance recording where it came from. ensureItem merges
  // the provided metadata into an existing item on re-import (idempotent metadata update).
  // An item that is already here keeps its visibility and its owner; only a NEW one gets them.
  const already = await deps.repo.getItem(mapped.identifier);
  const owner = options.mustBeOwnedBy;
  if (owner && already && already.createdById !== owner) throw new NotYourItemError(mapped.identifier);
  await ensureOwned(deps.repo, mapped.identifier, {
    identifier: mapped.identifier,
    mediatype: mapped.mediatype,
    ...(already ? {} : { visibility: allowedOrDefault(options.visibility ?? mapped.visibility) }),
    ...(options.createdById ? { createdById: options.createdById } : {}),
    // decided together with the write: an item someone else made a moment ago is not touched
    ...(owner ? { onlyIfOwnedBy: owner } : {}),
    metadata: {
      ...mapped.metadata,
      'x-archive-source': [ARCHIVE_ORG_BASE],
      'x-archive-source-identifier': [mapped.identifier],
    },
    createIfAbsent: true,
  });

  const outcomes: FileOutcome[] = [];
  const record = (o: FileOutcome): void => {
    outcomes.push(o);
    options.onOutcome?.(o);
  };
  // One pace for the whole import: a "slow down" answered to one file makes every file wait.
  const pace = new Pace({
    sleep: options.sleep ?? defaultSleep,
    ...(options.patienceMs != null ? { patienceMs: options.patienceMs } : {}),
    ...(options.slowDownBaseMs != null ? { baseMs: options.slowDownBaseMs } : {}),
    ...(options.onSlowDown ? { onWait: options.onSlowDown } : {}),
  });
  // Smallest first: the many small files of an item are in after minutes, not after its one huge
  // file; a file whose size is not given goes last. The outcomes are sorted by name at the end.
  const sizeOf = (f: PlannedFile): number => {
    const n = f.size != null ? Number.parseInt(f.size, 10) : Number.NaN;
    return Number.isFinite(n) && n >= 0 ? n : Number.MAX_SAFE_INTEGER;
  };
  const bySize = [...files].sort((a, b) => sizeOf(a) - sizeOf(b) || a.name.localeCompare(b.name));
  await runBounded(bySize, Math.max(1, options.concurrency ?? 2), async (file) => {
    if (options.shouldStop?.()) {
      record({ name: file.name, source: file.source, status: 'errored', reason: 'stopped' });
      return;
    }
    try {
      for (let attempt = 1; ; attempt += 1) {
        try {
          record(await importOneFile(deps, mapped.identifier, file, fetchImpl, options, pace));
          break;
        } catch (err) {
          // A download that went quiet: ask again (archive.org often answers from another server).
          if (!(err instanceof DownloadStalledError) || attempt >= 3 || options.signal?.aborted) throw err;
        }
      }
    } catch (err) {
      record({
        name: file.name,
        source: file.source,
        status: 'errored',
        reason: describeError(err),
        ...(err instanceof IaRateLimitedError ? { rateLimited: true } : {}),
        ...(err instanceof IaRequestError && err.status !== undefined ? { httpStatus: err.status } : {}),
      });
    }
  });

  outcomes.sort((a, b) => a.name.localeCompare(b.name));
  return { ...summarize(mapped.identifier, false, outcomes, plan.totalBytes), gaveUpRateLimited: pace.gaveUp };
}

async function importOneFile(
  deps: RunImportDeps,
  identifier: string,
  file: PlannedFile,
  fetchImpl: FetchFn,
  options: RunImportOptions,
  pace: Pace,
): Promise<FileOutcome> {
  const { repo, blobStore } = deps;
  const expected = { md5: file.md5, sha1: file.sha1 };
  const max = options.maxBytesPerFile;

  // Advertised-size pre-check: never fetch a file we already know is too large.
  if (max != null && file.size != null) {
    const adv = Number.parseInt(file.size, 10);
    if (Number.isFinite(adv) && adv > max) {
      return {
        name: file.name,
        source: file.source,
        status: 'skipped-too-large',
        size: adv,
        reason: `advertised ${adv} bytes > max ${max}`,
      };
    }
  }

  // Idempotent re-import: an existing current revision whose advertised digest already matches is
  // left untouched — BUT only when its content-addressed bytes are actually present at the recorded
  // size (a revision row is not proof of bytes; a DB restored without its blob dir must be repaired).
  const existing = (await repo.getItem(identifier))?.files.get(file.name)?.currentRevision;
  if (existing && digestMatches(existing, expected)) {
    const present = await blobStore.stat(existing.sha256);
    if (present && present.size === Number(existing.size)) {
      await repairFileDetails(repo, identifier, file, existing);
      return {
        name: file.name,
        source: file.source,
        status: 'skipped',
        revision: existing.revision,
        size: Number(existing.size),
      };
    }
  }

  assertArchiveOrgUrl(file.downloadUrl); // SSRF chokepoint for every byte GET

  // One deadline for the whole file (request, retries and body) plus the caller's stop signal.
  const signals = [
    ...(options.signal ? [options.signal] : []),
    ...(options.fileTimeoutMs ? [AbortSignal.timeout(options.fileTimeoutMs)] : []),
  ];
  const signal = signals.length > 0 ? AbortSignal.any(signals) : undefined;
  if (options.partialDir && (expected.md5 || expected.sha1)) {
    const kept = await importViaPartial(deps, options.partialDir, identifier, file, fetchImpl, options, pace, signal);
    return 'status' in kept ? kept : finishFile(deps, identifier, file, options, kept);
  }
  const res = await fetchWithRetry(file.downloadUrl, {
    fetchImpl,
    sleep: options.sleep ?? defaultSleep,
    maxRetries: options.maxRetries ?? 4,
    retryBaseMs: options.retryBaseMs ?? 500,
    ...(signal ? { signal } : {}),
    pace,
    headersTimeoutMs: options.stallMs ?? 120_000,
  });

  // Stream the body through an optional size cap into the blob store (no whole-file buffering).
  const source = toNodeStream(res.body);
  // Counts what arrives: for the progress shown to the person, and to notice a download gone quiet.
  let received = 0;
  let lastByteAt = Date.now();
  let sinceCheck = 0;
  let stalled = false;
  const meter = new Transform({
    transform(chunk: Buffer, _enc, done) {
      received += chunk.length;
      lastByteAt = Date.now();
      sinceCheck += chunk.length;
      options.onBytes?.(chunk.length, file.name);
      done(null, chunk);
    },
  });
  const metered = source.pipe(meter);
  source.on('error', (err) => meter.destroy(err));
  meter.on('error', () => undefined);
  const watch = watchDownload(options, () => lastByteAt, () => {
    const n = sinceCheck;
    sinceCheck = 0;
    return n;
  }, () => {
    stalled = true;
    source.destroy(new DownloadStalledError(file.name));
  });
  const settle = (): void => {
    clearInterval(watch);
    if (received) options.onBytes?.(-received, file.name); // the finished file is counted by its outcome
    received = 0;
  };
  const capped = max != null ? metered.pipe(byteCap(max)) : metered;
  if (capped !== metered) meter.on('error', (err) => capped.destroy(err));
  // `pipe` does not pass errors on: a connection reset mid-download must fail THIS file, not
  // surface as an unhandled error. An abort (stop / deadline) ends the download the same way.
  // The store attaches its own handling a moment later (after preparing its folder); until
  // then an error must have somewhere to go. The store still sees the stream as failed.
  source.on('error', () => undefined);
  capped.on('error', () => undefined);
  const onAbort = (): void => void source.destroy(new Error('download stopped'));
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  let sealed;
  try {
    sealed = await blobStore.put(capped);
  } catch (err) {
    signal?.removeEventListener('abort', onAbort);
    settle();
    if (stalled && !signal?.aborted) throw new DownloadStalledError(file.name);
    if (err instanceof MaxBytesExceededError) {
      return {
        name: file.name,
        source: file.source,
        status: 'skipped-too-large',
        reason: `stream exceeded max ${max} bytes`,
      };
    }
    throw err;
  }

  signal?.removeEventListener('abort', onAbort);
  settle();
  return finishFile(deps, identifier, file, options, sealed);
}

/** The bytes are stored: check them against what archive.org says they are, then record the file. */
async function finishFile(
  deps: RunImportDeps,
  identifier: string,
  file: PlannedFile,
  options: RunImportOptions,
  sealed: SealedBlob,
): Promise<FileOutcome> {
  const { repo } = deps;
  const expected = { md5: file.md5, sha1: file.sha1 };
  const actual = { md5: sealed.md5, sha1: sealed.sha1, sha256: sealed.sha256 };
  // Verify advertised digests (CONTRACT §2/§3). A mismatched blob is sealed at its TRUE content
  // address but never referenced — orphan GC reclaims it (CONTRACT §8.5). No revision is created.
  if (expected.md5 && expected.md5 !== sealed.md5) {
    return reject(file, 'md5 mismatch', expected, actual);
  }
  if (expected.sha1 && expected.sha1 !== sealed.sha1) {
    return reject(file, 'sha1 mismatch', expected, actual);
  }

  const revision = await repo.putFileRevision({
    identifier,
    filename: file.name,
    source: file.source, // PRESERVED from the plan (original|derivative)
    sha256: sealed.sha256,
    md5: sealed.md5,
    sha1: sealed.sha1,
    size: BigInt(sealed.size),
    ...(file.format ? { format: file.format } : {}),
    // The file keeps the date it has on archive.org; the listing shows that, not the import time.
    mtime: parseMtime(file.mtime),
    ...(file.fileMeta ? { fileMeta: file.fileMeta } : {}),
    // Who asked for the import: the files are theirs as if they had sent them.
    ...(options.createdById ? { uploadedById: options.createdById } : {}),
    ...(options.quota && options.quota.cap > 0
      ? { quota: { userId: options.quota.userId, cap: options.quota.cap, reservedCharge: 0n } }
      : {}),
  });

  const verified = Boolean(expected.md5 || expected.sha1);
  return {
    name: file.name,
    source: file.source,
    status: verified ? 'imported' : 'unverified-imported',
    revision: revision.revision,
    size: sealed.size,
    actual, // what was stored: the import job needs the content address to ask for thumbnails
    ...(verified ? {} : { reason: 'archive.org advertised no md5/sha1' }),
  };
}

/** `bytes START-END/TOTAL` that carries on exactly at `from` (and is of the size advertised). */
function carriesOnAt(contentRange: string | null, from: number, total: number | null): boolean {
  const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec((contentRange ?? '').trim());
  if (!m || Number(m[1]) !== from || Number(m[2]) < from) return false;
  return total == null || m[3] === '*' || Number(m[3]) === total;
}

/**
 * Download through a part kept on disk (see partialDownloads.ts), then store it. What is already
 * here is not asked for again: the request names the byte to carry on from, and only an answer
 * that says it starts exactly there is appended. Any other answer starts the file over. A
 * download that is cut off leaves its part for the next try; a finished one is stored and its
 * part removed, whether or not the bytes turn out to be the right ones (the caller checks: a
 * wrong file must never be carried on from).
 */
async function importViaPartial(
  deps: RunImportDeps,
  dir: string,
  identifier: string,
  file: PlannedFile,
  fetchImpl: FetchFn,
  options: RunImportOptions,
  pace: Pace,
  signal: AbortSignal | undefined,
): Promise<SealedBlob | FileOutcome> {
  const max = options.maxBytesPerFile;
  const adv = file.size != null ? Number.parseInt(file.size, 10) : Number.NaN;
  const total = Number.isFinite(adv) && adv >= 0 ? adv : null;
  await fs.mkdir(dir, { recursive: true });
  const part = partialPath(dir, identifier, file);
  const release = holdPartial(part);
  // What `onBytes` has been told so far for this file; handed back when the file ends.
  let counted = 0;
  const count = (n: number): void => {
    counted += n;
    if (n) options.onBytes?.(n, file.name);
  };
  const tooLarge = (): FileOutcome => ({
    name: file.name,
    source: file.source,
    status: 'skipped-too-large',
    reason: `stream exceeded max ${max} bytes`,
  });
  try {
    let have = await partialSize(part);
    const startOver = async (): Promise<void> => {
      await fs.rm(part, { force: true });
      count(-counted);
      have = 0;
      options.onPartial?.(file.name, 0);
    };
    if ((total != null && have > total) || (max != null && have > max)) await startOver();
    // A file that cannot fit in what the account has left is not downloaded at all: its part
    // would sit on disk outside anyone's limit, only to be refused when it is stored.
    if (options.quota && options.quota.cap > 0 && total != null) {
      const used = await deps.repo.getUserStorage(options.quota.userId);
      if (used.committedBytes + used.reservedBytes + BigInt(total) > BigInt(options.quota.cap)) {
        await startOver();
        throw new QuotaExceededError();
      }
    }
    if (have > 0) {
      options.onResumed?.(have, file.name);
      count(have);
    }
    // A part as long as the file was cut off after its last byte: nothing left to ask for.
    let complete = have > 0 && total != null && have === total;
    while (!complete) {
      const from = have;
      const res = await fetchWithRetry(file.downloadUrl, {
        fetchImpl,
        sleep: options.sleep ?? defaultSleep,
        maxRetries: options.maxRetries ?? 4,
        retryBaseMs: options.retryBaseMs ?? 500,
        ...(signal ? { signal } : {}),
        pace,
        headersTimeoutMs: options.stallMs ?? 120_000,
        ...(from > 0 ? { headers: { range: `bytes=${from}-` }, passStatuses: [416] } : {}),
      });
      if (from > 0 && res.status !== 200) {
        if (res.status !== 206 || !carriesOnAt(res.headers.get('content-range'), from, total)) {
          // Not the rest of this file (no ranges here, another copy, an odd answer): from the top.
          await cancelBody(res);
          await startOver();
          continue;
        }
      } else if (from > 0) {
        await startOver(); // the whole file was sent instead of the rest: take it as that
      }
      let stalled = false;
      let lastByteAt = Date.now();
      let sinceCheck = 0;
      const source = toNodeStream(res.body);
      // From here on the download can be torn down at any moment (a stop, a stall): the error
      // that carries must always have somewhere to go, also before anything reads the stream.
      source.on('error', () => undefined);
      const watch = watchDownload(options, () => lastByteAt, () => {
        const n = sinceCheck;
        sinceCheck = 0;
        return n;
      }, () => {
        stalled = true;
        source.destroy(new DownloadStalledError(file.name));
      });
      const onAbort = (): void => void source.destroy(new Error('download stopped'));
      signal?.addEventListener('abort', onAbort, { once: true });
      let out: Awaited<ReturnType<typeof fs.open>> | undefined;
      try {
        if (signal?.aborted) throw new Error('download stopped');
        // Written chunk by chunk and waited for: when the download is cut, everything that had
        // arrived is in the file (a stream torn down mid-way drops what it had not written yet).
        out = await fs.open(part, have > 0 ? 'a' : 'w');
        for await (const chunk of source) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          lastByteAt = Date.now();
          sinceCheck += buf.length;
          if (max != null && have + buf.length > max) throw new MaxBytesExceededError(max);
          await out.write(buf);
          have += buf.length;
          count(buf.length);
          options.onPartial?.(file.name, have);
        }
        await out.close();
        out = undefined;
      } catch (err) {
        await out?.close().catch(() => undefined);
        if (err instanceof MaxBytesExceededError) {
          await fs.rm(part, { force: true });
          options.onPartial?.(file.name, 0);
          return tooLarge();
        }
        // Cut off: what arrived stays on disk for the next try.
        if (stalled && !signal?.aborted) throw new DownloadStalledError(file.name);
        throw err;
      } finally {
        clearInterval(watch);
        signal?.removeEventListener('abort', onAbort);
        if (!source.destroyed) source.destroy();
      }
      complete = true;
    }
    if (signal?.aborted) throw new Error('download stopped');
    const sealed = await deps.blobStore.put(createReadStream(part));
    // Stored at the address of what it really is. Right or wrong, the part has served.
    await fs.rm(part, { force: true });
    options.onPartial?.(file.name, 0);
    return sealed;
  } finally {
    count(-counted); // the finished file is counted by its outcome
    release();
  }
}

function reject(
  file: PlannedFile,
  reason: string,
  expected: { md5?: string; sha1?: string },
  actual: { md5: string; sha1: string; sha256: string },
): FileOutcome {
  return { name: file.name, source: file.source, status: 'rejected', reason, expected, actual };
}

function digestMatches(
  rev: { md5: string; sha1: string },
  expected: { md5?: string; sha1?: string },
): boolean {
  if (expected.md5 && expected.md5 !== rev.md5.toLowerCase()) return false;
  if (expected.sha1 && expected.sha1 !== rev.sha1.toLowerCase()) return false;
  return Boolean(expected.md5 || expected.sha1); // need at least one advertised digest to be confident
}

function summarize(
  identifier: string,
  dryRun: boolean,
  outcomes: FileOutcome[],
  totalBytesPlanned: string,
): ImportResult {
  let imported = 0;
  let importedBytes = 0n;
  for (const o of outcomes) {
    if (o.status === 'imported' || o.status === 'unverified-imported') {
      imported += 1;
      if (o.size) importedBytes += BigInt(o.size);
    }
  }
  return {
    identifier,
    dryRun,
    files: outcomes,
    filesImported: imported,
    filesSkipped: outcomes.filter((o) => o.status === 'skipped' || o.status === 'skipped-too-large')
      .length,
    filesRejected: outcomes.filter((o) => o.status === 'rejected').length,
    filesErrored: outcomes.filter((o) => o.status === 'errored').length,
    totalBytesPlanned,
    totalBytesImported: importedBytes.toString(),
    gaveUpRateLimited: false,
  };
}

// ---------------------------------------------------------------------------
// HTTP helper: one GET with timeout-free retry/backoff honoring Retry-After
// ---------------------------------------------------------------------------

interface FetchRetryOptions {
  fetchImpl: FetchFn;
  sleep: (ms: number) => Promise<void>;
  maxRetries: number;
  retryBaseMs: number;
  signal?: AbortSignal;
  /** Shared by every request of one piece of work, so they slow down together. */
  pace: Pace;
  /** Answers with one of these statuses are handed back unread instead of thrown (never 429/503). */
  passStatuses?: readonly number[];
  /** Sent with the request, on every hop (a byte range must reach the server that has the file). */
  headers?: Record<string, string>;
  /**
   * How long each request may take to answer at all (its headers). Past it the request is dropped
   * and asked again like a broken connection: one that is accepted and then never answered must
   * not hold its place for ever. Only the wait for the answer: the body has its own watch.
   */
  headersTimeoutMs?: number;
}

/**
 * How fast one piece of work (an import, a description) asks archive.org for things. Every request
 * passes `enter()` first. When archive.org answers "slow down" (429/503), `slowDown()` makes ALL
 * requests wait: for as long as `Retry-After` says (else `baseMs`), doubling while it keeps
 * happening, and afterwards spaced out by a gap that shrinks again as downloads get through.
 * `patienceMs` bounds the total waiting with nothing getting through; past it `gaveUp` is set and
 * nothing more is asked for.
 */
export class Pace {
  private hold: Promise<void> = Promise.resolve();
  private spacing: Promise<void> = Promise.resolve();
  private turn = 0;
  private streak = 0;
  private waitedMs = 0;
  private gapMs = 0;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly baseMs: number;
  private readonly patienceMs: number;
  private readonly onWait: ((waitMs: number) => void) | undefined;
  gaveUp = false;

  constructor(opts: {
    sleep: (ms: number) => Promise<void>;
    baseMs?: number;
    patienceMs?: number;
    onWait?: (waitMs: number) => void;
  }) {
    this.sleep = opts.sleep;
    this.baseMs = opts.baseMs ?? 5_000;
    this.patienceMs = opts.patienceMs ?? 3_600_000;
    this.onWait = opts.onWait;
  }

  /** Wait until requests may go out again; returns a token to hand back to `slowDown()`. */
  async enter(signal?: AbortSignal): Promise<number> {
    await this.held(signal);
    if (this.gapMs > 0) {
      const gap = this.gapMs;
      const mine = (this.spacing = this.spacing.then(() => this.sleep(gap)));
      await waitUnlessStopped(mine, signal);
      await this.held(signal); // a "slow down" may have arrived meanwhile
    }
    return this.turn;
  }

  private async held(signal?: AbortSignal): Promise<void> {
    for (;;) {
      const hold = this.hold;
      await waitUnlessStopped(hold, signal);
      if (hold === this.hold) return;
    }
  }

  /** archive.org said "slow down". False = it has gone on too long; stop asking. */
  slowDown(turn: number, retryAfter: string | null): boolean {
    if (this.gaveUp) return false;
    // Another request already reported this same episode: just wait with everyone else.
    if (turn !== this.turn) return true;
    this.turn += 1;
    this.streak += 1;
    const asked = retryAfterMs(retryAfter);
    const wait = Math.min((asked ?? this.baseMs) * 2 ** Math.min(this.streak - 1, 20), MAX_SLOW_DOWN_WAIT_MS);
    if (this.waitedMs + wait > this.patienceMs) {
      this.gaveUp = true;
      return false;
    }
    this.waitedMs += wait;
    this.gapMs = Math.min(Math.max(this.gapMs * 2, 1_000), MAX_GAP_MS);
    this.onWait?.(wait);
    this.hold = this.sleep(wait);
    return true;
  }

  /** A request got through: forget the waiting so far and close the gap a little. */
  ok(): void {
    this.streak = 0;
    this.waitedMs = 0;
    this.gapMs = this.gapMs > 100 ? Math.floor(this.gapMs * 0.8) : 0;
  }
}

/** A numeric `Retry-After` (seconds) in milliseconds, or null. */
function retryAfterMs(retryAfter: string | null): number | null {
  if (!retryAfter) return null;
  const secs = Number.parseInt(retryAfter, 10);
  return Number.isFinite(secs) && secs >= 0 ? Math.max(secs * 1000, 1_000) : null;
}

/**
 * One GET that follows redirects itself, checking EVERY hop is still archive.org — a redirect
 * must not be able to send this server to another host or to something on its own network.
 */
async function fetchOnArchiveOrg(url: string, opts: FetchRetryOptions): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    assertArchiveOrgUrl(current);
    const answer = opts.headersTimeoutMs ? new AbortController() : null;
    const timer = answer
      ? setTimeout(() => answer.abort(new Error('archive.org did not answer in time')), opts.headersTimeoutMs)
      : undefined;
    const signal = answer ? (opts.signal ? AbortSignal.any([opts.signal, answer.signal]) : answer.signal) : opts.signal;
    let res: Response;
    try {
      res = await opts.fetchImpl(current, {
        redirect: 'manual',
        headers: { ...opts.headers, 'user-agent': USER_AGENT, accept: '*/*' },
        ...(signal ? { signal } : {}),
      });
    } finally {
      // Answered (or failed): from here on only the caller's own stop applies.
      clearTimeout(timer);
    }
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!location) return res;
    await cancelBody(res);
    current = new URL(location, current).toString();
  }
  throw new IaRequestError(`GET ${url} redirected too many times`);
}

/**
 * GET `url` with a generic UA. Network errors and 5xx are retried up to `maxRetries` times. A
 * "slow down" (429 or 503) is different: it is not this file's fault, so it does not use up an
 * attempt; the shared pace makes every request wait and the same request is then asked again,
 * until the pace's patience runs out (IaRateLimitedError). Returns the ok Response (body unread)
 * for the caller to stream/parse. Terminal 4xx throw immediately. The URL is assumed SSRF-checked.
 */
async function fetchWithRetry(url: string, opts: FetchRetryOptions): Promise<Response> {
  let lastErr: unknown;
  let attempt = 1;
  while (attempt <= opts.maxRetries) {
    const turn = await opts.pace.enter(opts.signal);
    if (opts.pace.gaveUp) throw new IaRateLimitedError(`GET ${url}: archive.org kept asking to slow down`);
    let res: Response;
    try {
      res = await fetchOnArchiveOrg(url, opts);
    } catch (err) {
      if (err instanceof SsrfBlockedError || opts.signal?.aborted) throw err;
      lastErr = err;
      if (attempt < opts.maxRetries) {
        await waitUnlessStopped(opts.sleep(backoff(attempt, null, opts.retryBaseMs)), opts.signal);
      }
      attempt += 1;
      continue;
    }
    if (res.ok) {
      opts.pace.ok();
      return res;
    }

    if (opts.passStatuses?.includes(res.status) && res.status !== 429 && res.status !== 503) {
      opts.pace.ok();
      return res;
    }
    await cancelBody(res); // free the socket before retrying
    if (res.status === 429 || res.status === 503) {
      if (opts.pace.slowDown(turn, res.headers.get('retry-after'))) continue; // same attempt, later
      throw new IaRateLimitedError(`GET ${url} → ${res.status}: archive.org kept asking to slow down`, res.status);
    }
    if (res.status >= 500) {
      lastErr = new IaRequestError(`GET ${url} → ${res.status}`, res.status);
      if (attempt < opts.maxRetries) {
        await waitUnlessStopped(opts.sleep(backoff(attempt, res.headers.get('retry-after'), opts.retryBaseMs)), opts.signal);
      }
      attempt += 1;
      continue;
    }
    // Terminal 4xx (incl. 404).
    throw new IaRequestError(`GET ${url} → ${res.status}`, res.status);
  }
  throw lastErr instanceof Error
    ? lastErr
    : new IaRequestError(`GET ${url} failed after ${opts.maxRetries} attempts`);
}

/**
 * One archive.org answer as text, for callers outside this file (the list of an account's
 * uploads): same host check on every hop, same retries, same shared pace as the downloads.
 */
export async function fetchArchiveOrgText(
  url: string,
  opts: {
    fetchImpl?: FetchFn;
    sleep?: (ms: number) => Promise<void>;
    signal?: AbortSignal;
    pace: Pace;
    maxRetries?: number;
    retryBaseMs?: number;
    passStatuses?: readonly number[];
    maxBytes?: number;
  },
): Promise<{ status: number; text: string }> {
  assertArchiveOrgUrl(url);
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (!fetchImpl) throw new Error('no fetch available; pass opts.fetchImpl');
  const res = await fetchWithRetry(url, {
    fetchImpl,
    sleep: opts.sleep ?? defaultSleep,
    maxRetries: opts.maxRetries ?? 3,
    retryBaseMs: opts.retryBaseMs ?? 500,
    pace: opts.pace,
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.passStatuses ? { passStatuses: opts.passStatuses } : {}),
  });
  return { status: res.status, text: await readTextCapped(res, opts.maxBytes ?? MAX_METADATA_BYTES) };
}

function backoff(attempt: number, retryAfter: string | null, baseMs: number): number {
  if (retryAfter) {
    const secs = Number.parseInt(retryAfter, 10);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, MAX_RETRY_WAIT_MS);
  }
  return Math.min(baseMs * 2 ** (attempt - 1), MAX_RETRY_WAIT_MS);
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Wait between attempts, but give up at once when the work is stopped. */
async function waitUnlessStopped(wait: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return wait;
  if (signal.aborted) throw new Error('stopped');
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      wait,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error('stopped'));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** The response body as text, refusing to hold more than `max` bytes in memory. */
async function readTextCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new IaRequestError('the description of that item is too large to import');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function cancelBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // the body may already be consumed/locked; we only want to release the socket.
  }
}

// ---------------------------------------------------------------------------
// Stream helpers
// ---------------------------------------------------------------------------

/** Thrown by the byte-cap transform when a stream exceeds the per-file ceiling. */
/** Nothing arrived for too long: the download was cut so it can be asked for again. */
export class DownloadStalledError extends Error {
  constructor(name: string) {
    super(`the download of ${name} stopped arriving`);
    this.name = 'DownloadStalledError';
  }
}

class MaxBytesExceededError extends Error {
  constructor(public readonly max: number) {
    super(`stream exceeded ${max} bytes`);
    this.name = 'MaxBytesExceededError';
  }
}

/** A Transform that passes bytes through but errors once the cumulative count exceeds `max`. */
function byteCap(max: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk, _enc, cb) {
      seen += chunk.length;
      if (seen > max) {
        cb(new MaxBytesExceededError(max));
        return;
      }
      cb(null, chunk);
    },
  });
}

/** web ReadableStream (undici) → Node Readable, streaming (no whole-file buffering). */
function toNodeStream(body: Response['body']): Readable {
  if (!body) return Readable.from(Buffer.alloc(0));
  return Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function toIaFile(raw: unknown): IaFile {
  const r = (raw ?? {}) as Record<string, unknown>;
  const file: IaFile = { name: String(r.name ?? '') };
  if (typeof r.source === 'string') file.source = r.source;
  if (typeof r.size === 'string') file.size = r.size;
  else if (typeof r.size === 'number') file.size = String(r.size);
  const md5 = firstString(r.md5);
  if (md5) file.md5 = md5;
  const sha1 = firstString(r.sha1);
  if (sha1) file.sha1 = sha1;
  const crc32 = firstString(r.crc32);
  if (crc32) file.crc32 = crc32;
  const format = firstString(r.format);
  if (format) file.format = format;
  const mtime = firstString(r.mtime);
  if (mtime) file.mtime = mtime;
  // The descriptive fields (track title, length, ...): a fixed list of keys, each one short string.
  // Nothing else archive.org says about a file is kept, and none of these is a field set above.
  Object.assign(file, cleanFileMeta(r));
  return file;
}

/**
 * A file already here with the right bytes may still lack what an older import did not keep: the
 * date it has on archive.org and its descriptive fields. Fill in whichever is missing, so importing
 * an item again repairs it without fetching a byte. Never fails the file: it is already imported.
 */
export async function repairFileDetails(
  repo: ItemRepository,
  identifier: string,
  file: Pick<PlannedFile, 'name' | 'mtime' | 'fileMeta'>,
  existing: { mtime?: Date; fileMeta?: FileMeta },
): Promise<void> {
  const mtime = existing.mtime === undefined ? parseMtime(file.mtime) : undefined;
  const fileMeta = existing.fileMeta === undefined ? file.fileMeta : undefined;
  if (mtime === undefined && fileMeta === undefined) return;
  try {
    await repo.fillRevisionDetails({
      identifier,
      filename: file.name,
      ...(mtime !== undefined ? { mtime } : {}),
      ...(fileMeta !== undefined ? { fileMeta } : {}),
    });
  } catch {
    // Left as it was; the next import tries again.
  }
}

/** archive.org's `mtime` is unix seconds as a string; anything else (missing, garbage, zero) is no date. */
export function parseMtime(mtime: string | undefined): Date | undefined {
  if (!mtime || !/^\d{1,11}$/.test(mtime.trim())) return undefined;
  const secs = Number.parseInt(mtime, 10);
  return secs > 0 ? new Date(secs * 1000) : undefined;
}

/** Normalize an IA metadata value (scalar | array | number) to an ordered string[] (drops empties). */
function toStringArray(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    return value.map((v) => String(v)).filter((v) => v !== '');
  }
  const s = String(value);
  return s === '' ? [] : [s];
}

function firstString(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  return undefined;
}

function describeError(err: unknown): string {
  if (err instanceof IaRequestError) {
    return err.status !== undefined
      ? `fetch failed (${err.status}): ${err.message}`
      : `fetch failed: ${err.message}`;
  }
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

/**
 * Run `worker` over `items` with at most `limit` in flight. Every runner is awaited to settlement
 * before this returns (no sibling keeps writing after an unexpected throw); the first rejection is
 * re-thrown only after all have stopped. The importer catches inside `worker`, so each file becomes
 * a reported outcome instead of throwing.
 */
async function runBounded<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const run = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      await worker(items[i]!);
    }
  };
  const runners: Promise<void>[] = [];
  for (let i = 0; i < Math.min(limit, items.length); i++) runners.push(run());
  const settled = await Promise.allSettled(runners);
  const failed = settled.find((s) => s.status === 'rejected');
  if (failed) throw (failed as PromiseRejectedResult).reason;
}

/**
 * Watches one download: `cut` is called when nothing has arrived for `stallMs`, or when fewer than
 * `slowMinBytes` arrived in the last `slowWindowMs`. `taken()` hands over (and resets) the bytes
 * that arrived since it was last asked.
 */
function watchDownload(
  options: Pick<RunImportOptions, 'stallMs' | 'slowWindowMs' | 'slowMinBytes'>,
  lastByteAt: () => number,
  taken: () => number,
  cut: () => void,
): ReturnType<typeof setInterval> {
  const stallMs = options.stallMs ?? 120_000;
  const windowMs = options.slowWindowMs ?? 15 * 60_000;
  const minBytes = options.slowMinBytes ?? 1024 * 1024;
  let windowStart = Date.now();
  let windowBytes = 0;
  const every = Math.min(5000, Math.max(10, Math.floor(Math.min(stallMs, windowMs) / 4)));
  return setInterval(() => {
    const now = Date.now();
    windowBytes += taken();
    if (now - lastByteAt() >= stallMs) return cut();
    if (now - windowStart < windowMs) return;
    if (windowBytes < minBytes) return cut();
    windowStart = now;
    windowBytes = 0;
  }, every);
}
