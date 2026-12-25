import type { Readable } from 'node:stream';

/**
 * Object-storage abstraction. Every adapter is S3-compatible under the hood, but the
 * app only ever talks to this interface, so the backing server is a config choice:
 *
 *   - Garage      (default self-host; Rust, AGPL, lightweight)
 *   - SeaweedFS   (scale-out self-host)
 *   - Mega S4 / Cloudflare R2 / Wasabi / AWS S3 (managed, production)
 *
 * Bytes (uploads, WACZ, derivatives) live here; Postgres holds only keys + metadata.
 */

export interface StorageObjectStat {
  key: string;
  size: number;
  etag?: string;
  contentType?: string;
  lastModified?: Date;
}

export interface PutOptions {
  contentType?: string;
  /** Cache-Control header to persist on the object (public item files are immutable). */
  cacheControl?: string;
  /** Arbitrary user metadata stored alongside the object. */
  metadata?: Record<string, string>;
}

export interface PresignOptions {
  expiresInSeconds?: number;
  contentType?: string;
  /** For presignPut of large files; informs multipart decisions at the call site. */
  contentLength?: number;
}

export type StorageBody = Buffer | Uint8Array | Readable;

export interface Storage {
  /** Human-readable adapter name, e.g. "s3:garage". */
  readonly name: string;

  put(key: string, body: StorageBody, opts?: PutOptions): Promise<StorageObjectStat>;
  get(key: string): Promise<Readable>;
  /** Range read — essential for WACZ/WARC replay and resumable downloads. */
  getRange(key: string, start: number, end?: number): Promise<Readable>;
  stat(key: string): Promise<StorageObjectStat | null>;
  delete(key: string): Promise<void>;
  list(prefix: string): AsyncIterable<StorageObjectStat>;

  /** Pre-signed URLs so clients read/write object storage directly, bypassing the API. */
  presignGet(key: string, opts?: PresignOptions): Promise<string>;
  presignPut(key: string, opts?: PresignOptions): Promise<string>;
}

/**
 * Deterministic key layout (CONTRACT §3, §6; four-identity digest model D14′).
 *
 * Physical bytes are stored ONCE under their content address — `blobs/<sha256>` — so two
 * logical files (or two captures) with identical payloads share a blob and dedup for free.
 * `{identifier}/{filename}` is the LOGICAL/export namespace only: an item's public URL maps
 * to a FileRevision, which points at a blob. The WEB engine (Python) owns `web/` keys; they
 * are listed here only so the two engines never collide in one bucket.
 *
 * Keys are derivable without the database so a bucket can be re-indexed from its contents.
 * Shard content addresses by their first two hex bytes to avoid giant flat prefixes.
 */
export const storageKeys = {
  /** Content-addressed immutable payload. `sha256` is lowercase hex (64 chars). */
  blob: (sha256: string) => `blobs/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`,

  /** Logical export path for an item file (serialization/egress only — NOT where bytes live). */
  itemFile: (identifier: string, filename: string) => `items/${identifier}/${filename}`,

  /** Item sidecar manifests (`{id}_meta.xml`, `{id}_files.xml`) for IA-compatible export. */
  itemSidecar: (identifier: string, suffix: string) => `items/${identifier}/${identifier}_${suffix}`,

  /** Staging area for an in-flight ias3/multipart upload before it is sealed into a blob. */
  upload: (uploadId: string) => `uploads/incoming/${uploadId}`,

  // --- WEB engine (Python-owned; keys reserved here to prevent cross-engine collisions) ---

  /** A WARC segment file. `segmentId` encodes collection + rotation (Python owns the scheme). */
  warcSegment: (collection: string, segmentId: string) =>
    `web/${collection}/warcs/${segmentId}.warc.gz`,
  /** Exported flat CDXJ index for a collection (export artifact; live index is Postgres, D16′). */
  cdxj: (collection: string, segmentId: string) => `web/${collection}/indexes/${segmentId}.cdxj`,
  /** Per-collection/crawl WACZ for client-side ReplayWeb.page ("plan-B mirror"). */
  wacz: (collection: string, waczId: string) => `web/${collection}/wacz/${waczId}.wacz`,
} as const;
