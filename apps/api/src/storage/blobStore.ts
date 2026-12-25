import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { storageKeys } from '@ia-foss/core';
import { S3BlobStore, s3BlobStoreFromEnv } from './s3BlobStore.js';

/**
 * Content-addressed blob store (CONTRACT §6.2, §8.4). Bytes live ONCE under their
 * SHA-256 content address, sharded exactly per core `storageKeys.blob`:
 *   blobs/<sha256[:2]>/<sha256[2:4]>/<sha256>
 *
 * `put` stages the incoming stream under `uploads/incoming/{uploadId}` while hashing
 * (md5/sha1/sha256 + size) over the stored bytes (CONTRACT §1 payload byte-domain:
 * the entity body as received — no re-decoding), then seals (atomic rename) into the
 * content-addressed key. This is the local-FS adapter that lets the ias3 wire contract
 * be exercised without live S3; the same interface can be backed by `core/storage.ts`
 * `Storage` (Garage/R2/S3) in a later milestone.
 */
export interface SealedBlob {
  /** Lowercase hex SHA-256 — the content address / storage key input. */
  sha256: string;
  /** Lowercase hex MD5 of the stored bytes (IA `_files.xml` / `/metadata` field). */
  md5: string;
  /** Lowercase hex SHA-1 of the stored bytes (IA `_files.xml` / `/metadata` field). */
  sha1: string;
  /** Byte length of the stored bytes. */
  size: number;
}

export interface BlobStat {
  sha256: string;
  size: number;
}

/** Options for a staged put. */
export interface PutOptions {
  /**
   * Hard byte ceiling (addendum §SESSION-04). When the staged stream exceeds `limitBytes`, the put
   * ABORTS mid-stream, removes the partial staging file, and throws {@link BlobSizeLimitError} — so
   * an over-cap / chunked-unknown-length upload is never buffered whole and leaves no sealed blob.
   * `null`/`undefined` ⇒ no limit (an unlimited-quota instance).
   */
  limitBytes?: number | null;
}

/** Thrown by `BlobStore.put` when a staged stream exceeds the supplied `limitBytes`. */
export class BlobSizeLimitError extends Error {
  readonly limitBytes: number;
  readonly observedBytes: number;
  constructor(limitBytes: number, observedBytes: number) {
    super(`upload exceeds the ${limitBytes}-byte limit`);
    this.name = 'BlobSizeLimitError';
    this.limitBytes = limitBytes;
    this.observedBytes = observedBytes;
  }
}

export interface BlobStore {
  /** Stage a stream, hash it, and seal it at its content address. Idempotent by address. Aborts with
   *  {@link BlobSizeLimitError} if `opts.limitBytes` is exceeded. */
  put(input: Readable, opts?: PutOptions): Promise<SealedBlob>;
  /** Read a sealed blob back by content address. Throws if absent. */
  get(sha256: string): Promise<Readable>;
  /** Partial read for Range/resume. `end` is inclusive (Node fs semantics). */
  getRange(sha256: string, start: number, end?: number): Promise<Readable>;
  /** Null when the blob has not been sealed. */
  stat(sha256: string): Promise<BlobStat | null>;
  /** Remove a sealed blob by content address. Idempotent (a missing blob is a no-op). Used ONLY for
   *  reference-safe reclamation of an orphaned, uncommitted upload (the caller guarantees nothing
   *  references the address); content-addressing means a later identical upload simply re-seals it. */
  delete(sha256: string): Promise<void>;
  /** Can the storage be reached and written to now? Throws when not (see /healthz/storage). */
  check?(signal?: AbortSignal): Promise<void>;
  /** The folder uploads are staged in while they are hashed (see sweepStaging). */
  readonly incomingDir?: string;
}

/**
 * Stage an incoming stream into `incomingDir/<uuid>` while hashing it (md5/sha1/sha256 + size) and
 * enforcing `opts.limitBytes`. Shared by every adapter: the content address is only known once the
 * whole stream has been read, so bytes always land in a local staging file first. On any failure
 * (including the size limit) the partial staging file is removed and the error rethrown. The caller
 * owns `stagingPath` afterwards and must move or remove it.
 */
export async function stageAndHash(
  input: Readable,
  incomingDir: string,
  opts?: PutOptions,
): Promise<{ stagingPath: string; sealed: SealedBlob }> {
  await fs.mkdir(incomingDir, { recursive: true });
  const stagingPath = path.join(incomingDir, randomUUID());

  const md5 = createHash('md5');
  const sha1 = createHash('sha1');
  const sha256 = createHash('sha256');
  let size = 0;
  // `null`/`undefined`/`<0` ⇒ no limit. A finite limit aborts the stream the moment it is crossed.
  const limit =
    opts?.limitBytes != null && opts.limitBytes >= 0 ? opts.limitBytes : Number.POSITIVE_INFINITY;

  const out = createWriteStream(stagingPath);
  try {
    await pipeline(input, async function* (source) {
      for await (const chunk of source) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        size += buf.length;
        if (size > limit) {
          // Abort BEFORE yielding the over-limit chunk so the partial file is bounded; the catch
          // below removes the staging file, so a rejected upload leaves no blob (§SESSION-04).
          throw new BlobSizeLimitError(limit, size);
        }
        md5.update(buf);
        sha1.update(buf);
        sha256.update(buf);
        yield buf;
      }
    }, out);
  } catch (err) {
    await fs.rm(stagingPath, { force: true });
    throw err;
  }

  return {
    stagingPath,
    sealed: {
      sha256: sha256.digest('hex'),
      md5: md5.digest('hex'),
      sha1: sha1.digest('hex'),
      size,
    },
  };
}

export class LocalFsBlobStore implements BlobStore {
  readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
  }

  private blobPath(sha256: string): string {
    return path.join(this.rootDir, storageKeys.blob(sha256));
  }

  get incomingDir(): string {
    return path.join(this.rootDir, 'uploads', 'incoming');
  }

  async check(): Promise<void> {
    await fs.mkdir(this.rootDir, { recursive: true });
    await fs.access(this.rootDir, fs.constants.W_OK);
  }

  async put(input: Readable, opts?: PutOptions): Promise<SealedBlob> {
    const { stagingPath, sealed } = await stageAndHash(input, this.incomingDir, opts);
    const finalPath = this.blobPath(sealed.sha256);
    await fs.mkdir(path.dirname(finalPath), { recursive: true });

    // Content-addressed: if the blob already exists the bytes are identical — dedup by
    // dropping the staging copy. Otherwise seal with an atomic rename (same filesystem).
    if (await exists(finalPath)) {
      await fs.rm(stagingPath, { force: true });
    } else {
      await fs.rename(stagingPath, finalPath);
    }
    return sealed;
  }

  async get(sha256: string): Promise<Readable> {
    const p = this.blobPath(sha256);
    if (!(await exists(p))) throw new Error(`blob not found: ${sha256}`);
    return createReadStream(p);
  }

  async getRange(sha256: string, start: number, end?: number): Promise<Readable> {
    const p = this.blobPath(sha256);
    if (!(await exists(p))) throw new Error(`blob not found: ${sha256}`);
    return createReadStream(p, end === undefined ? { start } : { start, end });
  }

  async stat(sha256: string): Promise<BlobStat | null> {
    const p = this.blobPath(sha256);
    try {
      const s = await fs.stat(p);
      return { sha256, size: s.size };
    } catch {
      return null;
    }
  }

  async delete(sha256: string): Promise<void> {
    // `force: true` makes a missing file a no-op, so the reclaim is idempotent (two racing releases
    // of the same orphan, or a never-sealed address, both resolve cleanly).
    await fs.rm(this.blobPath(sha256), { force: true });
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Clear the staging folder of uploads nobody will come back for: staging files (named by a UUID,
 * as stageAndHash names them; nothing else in the folder is touched) unchanged for `staleAfterMs`
 * (24 h). Run when a process starts.
 *
 * The API and the derive worker share the folder, so the other's uploads in progress are in it, and
 * nothing says from outside whether one is still wanted. Age is the only safe sign: a file being
 * written changes every moment, and a whole one is opened for its copy to the bucket at once (after
 * which removing its name does not disturb the copy). An empty file is kept as long as any other:
 * an upload whose first byte is slow to come is not abandoned (the 61 found after the outage of
 * 2026-12-21 were all more than a day old by the next start, or soon after). A file that cannot be
 * read or removed is left, counted as kept.
 */
const STAGING_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function sweepStaging(
  dir: string,
  opts: { now?: number; staleAfterMs?: number } = {},
): Promise<{ removed: number; kept: number; bytes: number }> {
  const now = opts.now ?? Date.now();
  const staleAfter = opts.staleAfterMs ?? 24 * 60 * 60_000;
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return { removed: 0, kept: 0, bytes: 0 }; // no folder yet: nothing was ever staged
  }
  let removed = 0;
  let kept = 0;
  let bytes = 0;
  for (const name of names) {
    if (!STAGING_NAME.test(name)) continue;
    const p = path.join(dir, name);
    try {
      const st = await fs.lstat(p);
      if (st.isFile() && now - st.mtimeMs > staleAfter) {
        await fs.rm(p, { force: true });
        removed += 1;
        bytes += st.size;
      } else {
        kept += 1;
      }
    } catch {
      kept += 1;
    }
  }
  return { removed, kept, bytes };
}

/** Create a LocalFsBlobStore rooted in a fresh temp dir (default wiring until S3 lands). */
export function createTempBlobStore(prefix = 'ia-foss-blobs-'): LocalFsBlobStore {
  const dir = path.join(os.tmpdir(), `${prefix}${randomUUID()}`);
  return new LocalFsBlobStore(dir);
}

/**
 * Default blob-store wiring, chosen by `IA_BLOB_BACKEND`:
 *
 *   - unset / `local` (default) — {@link LocalFsBlobStore}. With `IA_BLOB_DIR` set, bytes persist
 *     under that directory and survive restarts, and a separate process (worker, seed) pointing at
 *     the same dir shares the store. Unset (tests, ephemeral dev) it is a throwaway temp dir.
 *   - `s3` — {@link S3BlobStore} against any S3-compatible endpoint (Garage, Mega S4, R2, AWS…)
 *     configured by the `S3_*` variables. Opt-in: merely having `S3_*` set does NOT switch backends,
 *     so an existing local-volume deployment never changes under the operator.
 *
 * The content address (`blobs/<aa>/<bb>/<sha256>`) is identical in both, so a local blob dir can be
 * copied into a bucket as-is (see `scripts/migrate-blobs-to-s3.ts`).
 */
export function createBlobStore(env: NodeJS.ProcessEnv = process.env): BlobStore {
  const backend = (env.IA_BLOB_BACKEND ?? '').trim().toLowerCase();
  if (backend === 's3') return s3BlobStoreFromEnv(env);
  if (backend !== '' && backend !== 'local') {
    throw new Error(`IA_BLOB_BACKEND must be "local" or "s3" (got "${env.IA_BLOB_BACKEND}")`);
  }
  const dir = env.IA_BLOB_DIR?.trim();
  return dir ? new LocalFsBlobStore(dir) : createTempBlobStore();
}

export { S3BlobStore };
