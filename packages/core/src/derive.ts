/**
 * Derive PORT (CONTRACT §6/§8, D24) — the ITEMS-engine derivative-generation contract.
 *
 * archive.org runs "derive" tasks that turn an uploaded ORIGINAL into secondary files
 * (`__ia_thumb.jpg`, `*_djvu.txt`, spectrograms, …). This module defines ONLY the port and a
 * tiny registry: the pure, I/O-free shape a deriver must satisfy and how the worker selects
 * applicable ones. The IMPLEMENTATIONS live in `apps/api` (they need the blob store, `sharp`,
 * etc.) — core stays dependency-free, exactly like `storage.ts` defines the Storage port while
 * the adapters live in the app (CONTRACT §0, D13′).
 *
 * A deriver reads the original's bytes through {@link DeriveContext.readOriginal} (so core never
 * touches a file system or S3) and returns zero or more {@link DerivedOutput}s. The worker seals
 * each output into a content-addressed blob and commits it as a `source='derivative'`
 * FileRevision linked to the original via `derivedFromId` (four-identity digest model, D14′:
 * a derivative is a distinct payload, never a dedup of its parent).
 */

/** The ORIGINAL file a derive task runs against — the deriver's read-only input descriptor. */
export interface DeriveInput {
  /** Item identifier (`{identifier}/{filename}` logical namespace). */
  identifier: string;
  /** The original's logical filename within the item. */
  filename: string;
  /** The item's mediatype (`texts` | `image` | `audio` | …) — the primary applicability signal. */
  mediatype: string;
  /** The original's IA `format` label, when known (e.g. `text/plain`, `JPEG`). Optional. */
  format?: string;
  /** Content address (lowercase hex SHA-256) of the original's bytes — the key the context reads. */
  sha256: string;
  /** Byte length of the original. */
  size: bigint;
  /**
   * Names of the item's ORIGINAL files whose bytes the public may read (complete, not locked),
   * including this one when it qualifies. Lets a deriver that emits ONE file per item (the item
   * thumbnail) decide whether this file is the item's representative, instead of "whichever job
   * ran first". Optional: absent means the caller did not supply the item's file list.
   */
  siblings?: readonly string[];
}

/**
 * One file a deriver produced. The worker seals `bytes` into a content-addressed blob and commits
 * a `source='derivative'` FileRevision named `filename` with this `format`, linked to the original.
 * Bytes are held in memory (MVP): derivatives are small (thumbnails, extracted text). A streaming
 * variant can be added behind the same port later without changing callers.
 */
export interface DerivedOutput {
  /** Logical filename for the derivative within the item (e.g. `__ia_thumb.jpg`). */
  filename: string;
  /** The produced bytes. */
  bytes: Buffer;
  /** IA `format` label for the derivative (e.g. `Item Tile`, `Text`). */
  format: string;
  /**
   * When true, an existing derivative of this name that was made from a DIFFERENT original revision
   * is superseded by a new revision (the item's representative file changed, or its bytes were
   * replaced). Default false: an existing complete derivative is kept and the output skipped. A file
   * of this name that is not a derivative (uploaded or imported by a person) is never replaced.
   */
  replace?: boolean;
}

/**
 * Runtime services handed to a deriver so core stays I/O-free. The app implements this over the
 * blob store (`readOriginal` → read the content-addressed original) and its logger.
 */
export interface DeriveContext {
  /** Read the ORIGINAL's full bytes (from the content-addressed blob store). */
  readOriginal(): Promise<Buffer>;
  /** Optional structured log sink (the worker's logger); derivers should not assume it exists. */
  log?: (message: string, meta?: Record<string, unknown>) => void;
}

/**
 * A single derivation (thumbnail, full-text extraction, …). `module`/`moduleVersion` are recorded
 * on the `DeriveTask` catalog row so a re-derive can tell which code produced an output (IA pins
 * the deriver module + version per task). `appliesTo` is a cheap, pure predicate the worker uses to
 * pick derivers for an input; `run` does the actual work through the context.
 */
export interface Deriver {
  /** Stable module name (e.g. `thumbnail`, `fulltext`) — recorded on the DeriveTask row. */
  readonly module: string;
  /** Module version (semver-ish) — recorded on the DeriveTask row for reproducibility. */
  readonly moduleVersion: string;
  /** Pure predicate: does this deriver apply to `input`? (No I/O — just mediatype/format/filename.) */
  appliesTo(input: DeriveInput): boolean;
  /** Produce zero or more derivatives for `input`, reading the original via `ctx`. */
  run(input: DeriveInput, ctx: DeriveContext): Promise<DerivedOutput[]>;
}

/** A read-only collection of derivers with applicability selection. */
export interface DeriverRegistry {
  /** Every registered deriver, in registration order. */
  all(): readonly Deriver[];
  /** The subset whose `appliesTo(input)` is true, in registration order. */
  applicable(input: DeriveInput): Deriver[];
}

/**
 * Build an immutable {@link DeriverRegistry} over `derivers`. Selection is `appliesTo` in
 * registration order (deterministic); duplicate module names are allowed (the worker records each
 * task by module+version regardless). Pure — no I/O, safe to construct in core or the app.
 */
export function createDeriverRegistry(derivers: readonly Deriver[]): DeriverRegistry {
  const list = [...derivers];
  return {
    all(): readonly Deriver[] {
      return list;
    },
    applicable(input: DeriveInput): Deriver[] {
      return list.filter((d) => d.appliesTo(input));
    },
  };
}
