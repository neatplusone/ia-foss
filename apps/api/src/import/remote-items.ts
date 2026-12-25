import { Readable, Transform } from 'node:stream';
import type { MetadataMap, Visibility } from '@ia-foss/core';
import type { BlobStore } from '../storage/blobStore.js';
import type { ItemRepository } from '../repo/types.js';
import { cleanFileMeta, type FileMeta } from '../repo/fileMeta.js';
import {
  allowedOrDefault,
  isDroppedMetadataKey,
  parseMtime,
  planImport,
  repairFileDetails,
  type IaFile,
  type PlannedFile,
} from './iaImport.js';

/**
 * Instance-to-instance ITEMS import (design: docs/design/items-import.md).
 *
 * Pull an item — metadata + files — from a remote IA-FOSS or archive.org-compatible instance
 * using only its public read APIs, and land it through the existing repo + content-addressed
 * blob store so it is then served by our own `/metadata`, `/download`, `/advancedsearch.php`.
 *
 * IA compatibility (CONTRACT §6/§7) is why one importer serves both: another IA-FOSS instance
 * and archive.org expose the SAME read shapes. Nothing here invents new wire surface.
 *
 * WHAT is kept is decided by `planImport` in `iaImport.ts`, the same function the `/import` page
 * runs, so the two cannot differ: which metadata keys are dropped, which email addresses are
 * removed, which generated files are left out, what `source` a file gets and which of its details
 * are kept. This file only adds the part that differs: where the bytes come from (any source the
 * operator names, not archive.org alone). The rules apply to an IA-FOSS source as well. Its
 * `/metadata` lists its generated `_meta.xml`/`_files.xml` with `source: "metadata"` and gives a
 * file's details under the same keys (`routes/metadata.ts`), and its upload route stores whatever
 * metadata key a client sends, so an item there can carry `uploader`/`curation` just as one on
 * archive.org does (a mirror of a mirror made by an older importer does).
 *
 * Two pieces, kept separate so the client can be exercised with an injected `fetch` and the
 * ingest with in-memory/temp doubles (mirrors how `routes/download.ts` / `routes/ias3.ts` use
 * `deps.repo` + `deps.blobStore`):
 *   - RemoteItemsClient — pure, injectable fetch-based client (timeouts, retry/backoff).
 *   - ingestRemoteItem(deps, options) — the ingest function (ensureItem + put + verify + revision).
 */

// --- Remote wire shapes (what we READ from the source) ---------------------

/** One file entry from a remote `/metadata` `files[]` (CONTRACT §1/§6.2 encodings: hex md5/sha1). */
export interface RemoteFile {
  name: string;
  /** As the source says it: `original`, `derivative`, or `metadata` for a generated catalog file. */
  source?: string;
  format?: string;
  /** IA emits byte sizes as strings (CONTRACT §1). */
  size?: string;
  md5?: string;
  sha1?: string;
  crc32?: string;
  mtime?: string;
  /** What the source says about the file beyond its bytes: the allow-listed keys only (`repo/fileMeta.ts`). */
  fileMeta?: FileMeta;
}

/** Parsed remote `/metadata` body (only the load-bearing fields). */
export interface RemoteMetadata {
  identifier: string;
  mediatype?: string;
  /** Raw metadata map; scalar values normalized to single-element arrays. */
  metadata: MetadataMap;
  files: RemoteFile[];
  isDark: boolean;
}

export type FetchFn = typeof fetch;

/**
 * Handle a `request` consumer uses to keep the per-request timeout armed through body
 * consumption. A buffered consumer can ignore it (the retry loop disarms the timer when it
 * returns); a streaming consumer calls `keep()` to take ownership of the timer and `refresh()`
 * on each chunk so the deadline tracks body *inactivity* rather than total transfer time.
 */
interface BodyPump {
  /** The in-flight request's abort controller (fires on the inactivity timeout). */
  controller: AbortController;
  /** Push the inactivity deadline out — call as the body makes progress. No-op until `keep()`. */
  refresh(): void;
  /** Take ownership of the timer (the retry loop stops clearing it); returns a disposer. */
  keep(): () => void;
}

export interface RemoteItemsClientOptions {
  /** Base URL of the source instance, e.g. `https://archive.org` or another IA-FOSS host. */
  baseUrl: string;
  /** Injectable fetch (tests pass a fake; default global fetch). */
  fetch?: FetchFn;
  /** Per-request timeout in ms (default 30_000). */
  timeoutMs?: number;
  /** Max attempts for a retryable failure (default 3). */
  maxRetries?: number;
  /** Base backoff in ms, doubled per attempt (default 500). */
  retryBaseMs?: number;
  /** A generic client UA — never the operator's identity. */
  userAgent?: string;
  /** Injectable sleep (tests pass a no-op to avoid real backoff delays). */
  sleep?: (ms: number) => Promise<void>;
}

/** Raised when a remote item does not exist / is not anonymously visible (IA returns `{}`). */
export class RemoteItemNotFoundError extends Error {
  constructor(public readonly identifier: string) {
    super(`remote item not found or not public: ${identifier}`);
    this.name = 'RemoteItemNotFoundError';
  }
}

/** Raised when a remote request fails after exhausting retries. */
export class RemoteRequestError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'RemoteRequestError';
  }
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Best-effort release of an unread (error) response body so the socket is freed before a retry. */
async function cancelBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // ignore — the body may already be consumed/locked; we only want to release the socket.
  }
}

export class RemoteItemsClient {
  readonly baseUrl: string;
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;
  private readonly userAgent: string;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: RemoteItemsClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    if (!this.fetchFn) throw new Error('no fetch available; pass options.fetch');
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxRetries = Math.max(1, opts.maxRetries ?? 3);
    this.retryBaseMs = opts.retryBaseMs ?? 500;
    this.userAgent = opts.userAgent ?? 'ia-foss-import/0.1 (+items-import)';
    this.sleep = opts.sleep ?? defaultSleep;
  }

  /** `GET {base}/metadata/{identifier}`. Throws RemoteItemNotFoundError on an empty (`{}`) body. */
  async getMetadata(identifier: string): Promise<RemoteMetadata> {
    const body = await this.request(
      `/metadata/${encodeURIComponent(identifier)}`,
      (res) => res.json() as Promise<Record<string, unknown>>,
    );
    const rawMeta = body.metadata as Record<string, unknown> | undefined;
    const rawFiles = body.files as unknown[] | undefined;
    // IA returns `{}` for an absent / anon-invisible item.
    if (!rawMeta && !(Array.isArray(rawFiles) && rawFiles.length > 0)) {
      throw new RemoteItemNotFoundError(identifier);
    }
    const metadata = normalizeMetadata(rawMeta ?? {});
    const mediatype =
      firstString(rawMeta?.['mediatype']) ?? (metadata['mediatype']?.[0] as string | undefined);
    return {
      identifier,
      mediatype,
      metadata,
      files: Array.isArray(rawFiles) ? rawFiles.map(toRemoteFile) : [],
      isDark: body.is_dark === true,
    };
  }

  /**
   * `GET {base}/download/{identifier}/{filename}` → a Node Readable of the raw bytes. The path is
   * encoded per segment so subfolders survive (matches `apps/web/app/lib/api.ts` downloadUrl).
   */
  async getFile(identifier: string, filename: string): Promise<Readable> {
    const path =
      `/download/${encodeURIComponent(identifier)}/` +
      filename
        .split('/')
        .filter((s) => s !== '')
        .map(encodeURIComponent)
        .join('/');
    // The timeout stays armed through the WHOLE body transfer (staging into the blob store),
    // not just until headers arrive: `pump.keep()` hands timer ownership to the returned stream,
    // and each chunk `refresh()`es an inactivity deadline so a remote that sends headers then
    // stalls the body trips `controller.abort()` instead of hanging the import forever.
    return this.request(path, async (res, pump) => {
      const dispose = pump.keep();
      const webBody = res.body;
      if (!webBody) {
        dispose();
        return Readable.from(Buffer.alloc(0));
      }
      // undici/web ReadableStream → Node Readable (streaming, no whole-file buffering).
      const source = Readable.fromWeb(webBody as Parameters<typeof Readable.fromWeb>[0]);
      const ticker = new Transform({
        transform(chunk, _enc, cb) {
          pump.refresh();
          cb(null, chunk);
        },
      });
      const cleanup = (): void => dispose();
      source.on('error', (err) => ticker.destroy(err));
      ticker.on('end', cleanup).on('close', cleanup).on('error', cleanup);
      source.pipe(ticker);
      return ticker;
    });
  }

  /**
   * `GET {base}/advancedsearch.php?q=…&fl[]=identifier&output=json&rows=N` → identifiers.
   * Enumeration primitive for batch import; the operator loops ingestRemoteItem over the result.
   */
  async searchIdentifiers(query: string, rows = 50): Promise<string[]> {
    const params = new URLSearchParams({ q: query, output: 'json', rows: String(rows) });
    params.append('fl[]', 'identifier');
    const body = await this.request(
      `/advancedsearch.php?${params.toString()}`,
      (res) => res.json() as Promise<{ response?: { docs?: Record<string, unknown>[] } }>,
    );
    const docs = body.response?.docs ?? [];
    return docs.map((d) => String(d.identifier ?? '')).filter((id) => id !== '');
  }

  /**
   * One GET with timeout + retry/backoff on network error / 429 / 5xx (honoring Retry-After).
   *
   * The timeout/abort stays active THROUGH body consumption: `consume` reads the body (JSON parse
   * or file staging) while the timer is still armed, so a remote that sends headers then stalls
   * the body aborts instead of hanging, and a buffered-body failure (abort/parse error) re-enters
   * the retry loop like any other attempt. A non-ok response body is cancelled before a retry so
   * the socket is released. A streamed body (see `getFile`) takes over the timer via `pump.keep()`
   * and keeps it armed until the stream ends.
   */
  private async request<T>(
    path: string,
    consume: (res: Response, pump: BodyPump) => Promise<T>,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      const controller = new AbortController();
      let timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let owned = false; // the consumer took over the timer (streamed body outliving this call)
      const pump: BodyPump = {
        controller,
        refresh: () => {
          if (!owned) return;
          clearTimeout(timer);
          timer = setTimeout(() => controller.abort(), this.timeoutMs);
        },
        keep: () => {
          owned = true;
          return () => clearTimeout(timer);
        },
      };
      try {
        const res = await this.fetchFn(url, {
          redirect: 'follow',
          signal: controller.signal,
          headers: { 'user-agent': this.userAgent, accept: '*/*' },
        });
        if (res.ok) return await consume(res, pump);
        // Release the unread error body before deciding to retry so the socket is freed.
        await cancelBody(res);
        // Retry 429 + 5xx; other 4xx are terminal.
        if (res.status === 429 || res.status >= 500) {
          lastErr = new RemoteRequestError(`GET ${path} → ${res.status}`, res.status);
          if (attempt < this.maxRetries) {
            await this.sleep(this.backoff(attempt, res.headers.get('retry-after')));
            continue;
          }
          throw lastErr;
        }
        throw new RemoteRequestError(`GET ${path} → ${res.status}`, res.status);
      } catch (err) {
        if (err instanceof RemoteRequestError && err.status !== undefined && err.status < 500 && err.status !== 429) {
          throw err; // terminal 4xx — do not retry
        }
        lastErr = err;
        if (attempt < this.maxRetries) {
          await this.sleep(this.backoff(attempt, null));
          continue;
        }
      } finally {
        // A streamed body owns the timer now (cleared when the stream ends); a buffered body is
        // fully consumed (or failed) by here, so disarm it.
        if (!owned) clearTimeout(timer);
      }
    }
    throw lastErr instanceof Error
      ? lastErr
      : new RemoteRequestError(`GET ${path} failed after ${this.maxRetries} attempts`);
  }

  private backoff(attempt: number, retryAfter: string | null): number {
    if (retryAfter) {
      const secs = Number.parseInt(retryAfter, 10);
      if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
    }
    return this.retryBaseMs * 2 ** (attempt - 1);
  }
}

// --- Ingest ----------------------------------------------------------------

export interface IngestDeps {
  repo: ItemRepository;
  blobStore: BlobStore;
  client: RemoteItemsClient;
}

export interface IngestOptions {
  /** Source identifier to import. The local identifier equals the remote one in this slice. */
  identifier: string;
  /** Optional subset of filenames; default = every file the source lists that is not a generated one. */
  filenames?: string[];
  /** Local visibility for the imported item (default `public`). */
  visibility?: Visibility;
  /** Bounded file-fetch concurrency (default 2 — D31 politeness). */
  concurrency?: number;
  /**
   * Redact bare email-address metadata values (PII) — default TRUE. A remote archive.org-compatible
   * source can carry an account email in item metadata; scrub it so this instance never re-serves
   * it via `/metadata`. False keeps such values, but never the keys `mapIaMetadata` always drops
   * (`uploader`, `curation`, `scanner`, ...).
   */
  scrubEmails?: boolean;
}

export type FileStatus =
  | 'imported'
  | 'skipped'
  | 'rejected'
  | 'unverified-imported'
  /** The file could not be fetched/staged (404, broken stream, storage error) — reported, not thrown. */
  | 'errored';

export interface FileOutcome {
  filename: string;
  status: FileStatus;
  revision?: number;
  size?: number;
  reason?: string;
  expected?: { md5?: string; sha1?: string };
  actual?: { md5: string; sha1: string; sha256: string };
}

export interface ImportReport {
  identifier: string;
  sourceBaseUrl: string;
  mediatype?: string;
  filesImported: number;
  filesSkipped: number;
  filesRejected: number;
  /** Files whose fetch/stage failed (recorded per-file, never thrown out of the batch). */
  filesErrored: number;
  files: FileOutcome[];
}

/**
 * Import one remote item into this engine. Returns a per-file report. Does not throw on a
 * per-file failure (reject/unverified are recorded); throws only when the remote item itself is
 * unreachable / not found (so a batch caller can surface it and continue to the next id).
 */
export async function ingestRemoteItem(
  deps: IngestDeps,
  options: IngestOptions,
): Promise<ImportReport> {
  const { repo, client } = deps;
  const identifier = options.identifier;
  const meta = await client.getMetadata(identifier);

  // The plan the `/import` page would make of the same document: metadata without the dropped
  // keys and bare emails, files without the generated ones, each with its source and details.
  // The item is stored under the name that was ASKED for, whatever name the source's own metadata
  // gives: a source must not be able to write into another item here.
  const plan = planImport(
    {
      identifier,
      metadata: { ...meta.metadata, identifier },
      files: meta.files.map(toIaFile),
    },
    { scrubEmails: options.scrubEmails ?? true },
  );
  const metadata: MetadataMap = { ...plan.mapped.metadata };

  // An item already here keeps its visibility; a new one gets the asked-for one where this
  // archive allows it, else the archive's default.
  const already = await repo.getItem(identifier);
  // An item brought from this same source before the dropped keys were dropped still has them
  // (`curation` carries a staff email). Importing it again removes them: a key given with no
  // values is deleted by `ensureItem`. Only a value that is word for word what the source says
  // now is removed, since that is what shows it was copied from there and not written here.
  if (already && already.metadata['x-archive-source']?.[0] === client.baseUrl) {
    for (const [key, values] of Object.entries(already.metadata)) {
      if (!isDroppedMetadataKey(key)) continue;
      const theirs = meta.metadata[key];
      if (theirs && theirs.length === values.length && theirs.every((v, i) => v === values[i])) metadata[key] = [];
    }
  }
  // Provenance (§4), added after the scrub so it is never touched by it.
  metadata['x-archive-source'] = [client.baseUrl];
  metadata['x-archive-source-identifier'] = [identifier];

  await repo.ensureItem({
    identifier,
    mediatype: plan.mapped.mediatype,
    ...(already ? {} : { visibility: allowedOrDefault(options.visibility ?? 'public') }),
    metadata,
    createIfAbsent: true,
  });

  const wanted = options.filenames ? new Set(options.filenames) : null;
  const files = plan.files.filter((f) => !wanted || wanted.has(f.name));

  const outcomes: FileOutcome[] = [];
  // A single file's fetch/stage failure is recorded as a per-file `errored` outcome, NOT thrown:
  // otherwise one rejection would abort `runBounded`'s `Promise.all` while the other concurrent
  // runners keep writing revisions (and the CLI advances / disconnects Prisma mid-write). Every
  // worker settles before this returns, so no write is left in flight.
  await runBounded(files, Math.max(1, options.concurrency ?? 2), async (file) => {
    try {
      outcomes.push(await importOneFile(deps, identifier, file));
    } catch (err) {
      outcomes.push({ filename: file.name, status: 'errored', reason: describeError(err) });
    }
  });

  // Keep report order stable (concurrency pushes out of order).
  outcomes.sort((a, b) => a.filename.localeCompare(b.filename));
  return {
    identifier,
    sourceBaseUrl: client.baseUrl,
    mediatype: plan.mapped.mediatype,
    filesImported: outcomes.filter(
      (o) => o.status === 'imported' || o.status === 'unverified-imported',
    ).length,
    filesSkipped: outcomes.filter((o) => o.status === 'skipped').length,
    filesRejected: outcomes.filter((o) => o.status === 'rejected').length,
    filesErrored: outcomes.filter((o) => o.status === 'errored').length,
    files: outcomes,
  };
}

/** A terse, log-safe one-line description of a thrown value (no stack, no secrets). */
function describeError(err: unknown): string {
  if (err instanceof RemoteRequestError) {
    return err.status !== undefined ? `fetch failed (${err.status}): ${err.message}` : `fetch failed: ${err.message}`;
  }
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

async function importOneFile(
  deps: IngestDeps,
  identifier: string,
  file: PlannedFile,
): Promise<FileOutcome> {
  const { repo, blobStore, client } = deps;
  const filename = file.name;
  const expected = { md5: file.md5, sha1: file.sha1 };

  // Idempotency / resume (§5): an existing current revision whose advertised digest already
  // matches is left untouched — BUT only when its content-addressed bytes are actually present
  // in the blob store at the recorded size. A revision row is not proof of bytes: a DB restored
  // without its blob dir, or a fresh/ephemeral blob store, leaves "present" rows whose bytes are
  // gone (download.ts then 404s at `blobStore.stat`). In that bytes-vs-rows gap we must refetch
  // and restore the blob rather than falsely report "skipped" (same gap that bit the seed).
  const existing = (await repo.getItem(identifier))?.files.get(filename)?.currentRevision;
  if (existing && digestMatches(existing, expected)) {
    const present = await blobStore.stat(existing.sha256);
    if (present && present.size === Number(existing.size)) {
      // The bytes are here; the date and details an earlier import did not keep are filled in.
      await repairFileDetails(repo, identifier, file, existing);
      return {
        filename,
        status: 'skipped',
        revision: existing.revision,
        size: Number(existing.size),
      };
    }
    // Row exists but the backing blob is missing/wrong-size — fall through to refetch + restore.
  }

  // Fetch → stage → hash → seal (CONTRACT §1 payload byte-domain, §8.4).
  const stream = await client.getFile(identifier, filename);
  const sealed = await blobStore.put(stream);
  const actual = { md5: sealed.md5, sha1: sealed.sha1, sha256: sealed.sha256 };

  // Verify digest (§3). A mismatched blob is sealed at its true content address but never
  // referenced — the objects-without-rows orphan reconciliation GCs (CONTRACT §8.5).
  if (expected.md5 && expected.md5 !== sealed.md5) {
    return rejected(filename, 'md5 mismatch', expected, actual);
  }
  if (expected.sha1 && expected.sha1 !== sealed.sha1) {
    return rejected(filename, 'sha1 mismatch', expected, actual);
  }

  const revision = await repo.putFileRevision({
    identifier,
    filename,
    source: file.source,
    sha256: sealed.sha256,
    md5: sealed.md5,
    sha1: sealed.sha1,
    size: BigInt(sealed.size),
    format: file.format,
    mtime: parseMtime(file.mtime),
    ...(file.fileMeta ? { fileMeta: file.fileMeta } : {}),
  });

  const verified = Boolean(expected.md5 || expected.sha1);
  return {
    filename,
    status: verified ? 'imported' : 'unverified-imported',
    revision: revision.revision,
    size: sealed.size,
    ...(verified ? {} : { reason: 'remote advertised no md5/sha1' }),
  };
}

function rejected(
  filename: string,
  reason: string,
  expected: { md5?: string; sha1?: string },
  actual: { md5: string; sha1: string; sha256: string },
): FileOutcome {
  return { filename, status: 'rejected', reason, expected, actual };
}

function digestMatches(
  rev: { md5: string; sha1: string },
  expected: { md5?: string; sha1?: string },
): boolean {
  if (expected.md5 && expected.md5 !== rev.md5.toLowerCase()) return false;
  if (expected.sha1 && expected.sha1 !== rev.sha1.toLowerCase()) return false;
  // Require at least one advertised digest to claim a confident match.
  return Boolean(expected.md5 || expected.sha1);
}

// --- helpers ---------------------------------------------------------------

function toRemoteFile(raw: unknown): RemoteFile {
  const r = (raw ?? {}) as Record<string, unknown>;
  const file: RemoteFile = { name: String(r.name ?? '') };
  if (typeof r.source === 'string') file.source = r.source;
  const format = firstString(r.format);
  if (format) file.format = format;
  if (typeof r.size === 'string') file.size = r.size;
  else if (typeof r.size === 'number') file.size = String(r.size);
  const md5 = firstString(r.md5);
  if (md5) file.md5 = md5;
  const sha1 = firstString(r.sha1);
  if (sha1) file.sha1 = sha1;
  const crc32 = firstString(r.crc32);
  if (crc32) file.crc32 = crc32;
  const mtime = firstString(r.mtime);
  if (mtime) file.mtime = mtime;
  // Only the allow-listed keys, each one short string; nothing else the source says is kept.
  const fileMeta = cleanFileMeta(r);
  if (fileMeta) file.fileMeta = fileMeta;
  return file;
}

/** A remote file entry in the shape `planImport` reads: its details beside its other fields. */
function toIaFile(file: RemoteFile): IaFile {
  const { fileMeta, ...rest } = file;
  return { ...fileMeta, ...rest };
}

/** Normalize an IA metadata object (scalar | array values) to our MetadataMap (ordered arrays). */
function normalizeMetadata(raw: Record<string, unknown>): MetadataMap {
  const map: MetadataMap = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) {
      const vals = value.map((v) => String(v)).filter((v) => v !== '');
      if (vals.length > 0) map[key] = vals;
    } else {
      map[key] = [String(value)];
    }
  }
  return map;
}

function firstString(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  return undefined;
}

/**
 * Run `worker` over `items` with at most `limit` in flight. Every runner is awaited to settlement
 * (`allSettled`) before this returns — so an unexpected worker rejection can NOT leave sibling
 * runners writing in the background — and the first rejection (if any) is re-thrown only after all
 * have stopped. Callers that must not throw (the importer) catch inside `worker` so each item
 * becomes a reported outcome instead.
 */
async function runBounded<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const runners: Promise<void>[] = [];
  const run = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      await worker(items[i]!);
    }
  };
  for (let i = 0; i < Math.min(limit, items.length); i++) runners.push(run());
  const settled = await Promise.allSettled(runners);
  const failed = settled.find((s) => s.status === 'rejected');
  if (failed) throw (failed as PromiseRejectedResult).reason;
}
