import { Readable } from 'node:stream';
import type { DeriveContext, DeriveInput, DeriverRegistry } from '@ia-foss/core';
import type { BlobStore } from '../storage/blobStore.js';
import type { ItemRepository } from '../repo/types.js';
import type { DeriveJobData } from './queue.js';
import { lockedNamesOf } from '../native/lockedFiles.js';
import type { PlanningDeriver, RefreshableOutput, StreamingDeriveContext } from './types.js';

/**
 * Derive RUNNER — the transport-free core of the worker (CONTRACT §6/§8, D24).
 *
 * Given a job `{identifier, filename, sha256}`, it: loads the item + the ORIGINAL revision, selects
 * applicable derivers from the registry, and for each one creates a `DeriveTask` catalog row, CLAIMS
 * it (lease + fencing token), runs the deriver, seals every output into a content-addressed blob and
 * commits it as a `source='derivative'` FileRevision linked via `derivedFromId`, then marks the task
 * completed/failed. Idempotent: a derivative whose filename already has a COMPLETE current revision is
 * skipped, so a re-run (BullMQ retry, re-enqueue) is a no-op rather than piling up revisions. The one
 * exception is an output marked `replace` whose existing derivative came from a different original
 * revision (`DerivedOutput.replace`, used by the item thumbnail), or marked `refresh` whose existing
 * derivative came from an earlier revision of the same file (`RefreshableOutput`, the waveform).
 *
 * A deriver that names its outputs up front (`PlanningDeriver.outputNames`) is skipped before any
 * task is created or byte read when all of them are already there. The item is read again after a
 * deriver ran: a slow one (decoding sound) leaves time for the file to be replaced or locked, or
 * for an import to bring the same derivative, and none of those must be overwritten.
 *
 * It depends only on the repo + blob-store + registry PORTS, so it runs under vitest with the
 * in-memory repo and a temp blob store — no Redis, no BullMQ, no live DB.
 */

export interface DeriveRunnerDeps {
  repo: ItemRepository;
  blobStore: BlobStore;
  registry: DeriverRegistry;
  /** Lease duration stamped on a claimed task (ms). Default 5 min. */
  leaseMs?: number;
  log?: {
    info?: (obj: unknown, msg?: string) => void;
    warn?: (obj: unknown, msg?: string) => void;
    error?: (obj: unknown, msg?: string) => void;
  };
}

/** Outcome of processing a job — for the worker log + tests. */
export interface DeriveRunResult {
  /** Why the job did nothing (no derivable file / stale / already derived); absent when it ran. */
  skipped?: 'no-item' | 'no-revision' | 'stale' | 'not-original' | 'no-deriver' | 'locked';
  /** Number of derivative files committed. */
  produced: number;
  /** Number of outputs skipped because the derivative already existed. */
  alreadyPresent: number;
  /** taskIds created for this job (one per applicable deriver). */
  taskIds: bigint[];
}

const DEFAULT_LEASE_MS = 5 * 60_000;

/** A monotonic-ish fencing token source. `Date.now()` is monotone enough for the single-worker MVP
 *  and strictly increasing across claims within a process when nudged by a counter. */
let fencingCounter = 0n;
function nextFencingToken(): bigint {
  fencingCounter += 1n;
  return BigInt(Date.now()) * 1000n + (fencingCounter % 1000n);
}

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

export async function processDeriveJob(
  deps: DeriveRunnerDeps,
  job: DeriveJobData,
): Promise<DeriveRunResult> {
  const { repo, blobStore, registry } = deps;
  const leaseMs = deps.leaseMs ?? DEFAULT_LEASE_MS;
  const result: DeriveRunResult = { produced: 0, alreadyPresent: 0, taskIds: [] };

  const item = await repo.getItem(job.identifier);
  if (!item) return { ...result, skipped: 'no-item' };

  const file = item.files.get(job.filename);
  const rev = file?.currentRevision;
  if (!rev || rev.state !== 'complete') return { ...result, skipped: 'no-revision' };
  // The original was overwritten since enqueue (D24: never derive against a replaced input).
  if (rev.sha256 !== job.sha256) return { ...result, skipped: 'stale' };
  // Only derive from ORIGINALS — never cascade a derive off a derivative.
  if (rev.source !== 'original') return { ...result, skipped: 'not-original' };
  // A LOCKED file is its owner's alone: nothing readable by others (text, a picture) is made from it.
  const lockedNames = lockedNamesOf(item);
  if (lockedNames.has(job.filename)) return { ...result, skipped: 'locked' };

  // The item's publicly readable originals: a one-per-item deriver (the thumbnail) picks the item's
  // representative among them. A LOCKED file is left out, so its picture never becomes a thumbnail
  // anyone can fetch.
  const siblings: string[] = [];
  for (const [name, f] of item.files) {
    const cur = f.currentRevision;
    if (cur && cur.state === 'complete' && cur.source === 'original' && !lockedNames.has(name)) {
      siblings.push(name);
    }
  }

  const input: DeriveInput = {
    identifier: job.identifier,
    filename: job.filename,
    mediatype: item.mediatype,
    sha256: rev.sha256,
    size: rev.size,
    siblings,
    ...(rev.format !== undefined ? { format: rev.format } : {}),
  };

  const derivers = registry.applicable(input);
  if (derivers.length === 0) return { ...result, skipped: 'no-deriver' };

  const parentRevId = rev.id;
  // Earlier revisions of this same file: a `refresh` output made from one of them is redrawn.
  const earlierRevIds = new Set<string>();
  for (const r of file?.revisions ?? []) {
    if (r.id !== undefined && r.id !== parentRevId) earlierRevIds.add(r.id);
  }
  /** Whether an output named `name` is left alone because that file is already there. */
  const keeps = (snapshot: typeof item, name: string, out: { replace?: boolean; refresh?: boolean }): boolean => {
    const existing = snapshot.files.get(name)?.currentRevision;
    if (!existing || existing.state !== 'complete') return false;
    // A file of that name a person uploaded or imported (source 'original') is never replaced.
    if (existing.source !== 'derivative' || parentRevId === undefined) return true;
    // `replace`: made from a DIFFERENT original revision (the representative file changed or was
    // overwritten). `refresh`: made from an earlier revision of this same file.
    if (out.replace === true && existing.derivedFromId !== parentRevId) return false;
    if (out.refresh === true && existing.derivedFromId !== undefined && earlierRevIds.has(existing.derivedFromId)) {
      return false;
    }
    return true;
  };

  const ctx: StreamingDeriveContext = {
    readOriginal: async () => streamToBuffer(await blobStore.get(rev.sha256)),
    openOriginal: async () => blobStore.get(rev.sha256),
    log: (message, meta) => deps.log?.info?.({ ...meta }, message),
  };

  const errors: unknown[] = [];
  let current = item;
  for (const deriver of derivers) {
    // Everything this deriver would write is already there: nothing to do, nothing to read.
    const planned = (deriver as PlanningDeriver).outputNames?.(input);
    if (planned && planned.length > 0 && planned.every((name) => keeps(current, name, { refresh: true }))) {
      result.alreadyPresent += planned.length;
      continue;
    }

    const task = await repo.createDeriveTask({
      identifier: job.identifier,
      cmd: `derive:${deriver.module}`,
      module: deriver.module,
      moduleVersion: deriver.moduleVersion,
      ...(parentRevId !== undefined ? { inputRevision: parentRevId } : {}),
    });
    result.taskIds.push(task.taskId);

    const fencingToken = nextFencingToken();
    const claimed = await repo.claimDeriveTask(task.taskId, { fencingToken, leaseMs });
    if (!claimed) {
      // Another worker owns it (should not happen in the single-worker MVP). Leave it to them.
      deps.log?.warn?.({ taskId: task.taskId.toString() }, 'derive task not claimable; skipping');
      continue;
    }

    try {
      const outputs: RefreshableOutput[] = await deriver.run(input, ctx);
      // Read the item again: while the deriver ran, the original may have been replaced or locked
      // (nothing is published from it then), or an import may have brought the same file.
      if (outputs.length > 0) {
        const fresh = await repo.getItem(job.identifier);
        const now = fresh?.files.get(job.filename)?.currentRevision;
        const sameRevision =
          now !== undefined &&
          now.state === 'complete' &&
          now.source === 'original' &&
          now.sha256 === rev.sha256 &&
          // The very revision that was read, not a later upload of the same bytes.
          (now.id === undefined || rev.id === undefined || now.id === rev.id);
        if (!fresh || !sameRevision || lockedNamesOf(fresh).has(job.filename)) {
          deps.log?.warn?.({ taskId: task.taskId.toString(), module: deriver.module }, 'original changed while deriving; outputs dropped');
          await repo.completeDeriveTask(task.taskId, { fencingToken });
          continue;
        }
        current = fresh;
      }
      for (const out of outputs) {
        // Idempotency: skip if this derivative filename already has a complete current revision
        // (see `keeps` for the two exceptions, `replace` and `refresh`).
        if (keeps(current, out.filename, out)) {
          result.alreadyPresent += 1;
          continue;
        }
        const sealed = await blobStore.put(Readable.from(out.bytes));
        await repo.putFileRevision({
          identifier: job.identifier,
          filename: out.filename,
          sha256: sealed.sha256,
          md5: sealed.md5,
          sha1: sealed.sha1,
          size: BigInt(sealed.size),
          source: 'derivative',
          format: out.format,
          ...(parentRevId !== undefined ? { derivedFromId: parentRevId } : {}),
        });
        result.produced += 1;
      }
      await repo.completeDeriveTask(task.taskId, { fencingToken });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await repo.failDeriveTask(task.taskId, message, { fencingToken });
      deps.log?.error?.({ err, taskId: task.taskId.toString(), module: deriver.module }, 'deriver failed');
      errors.push(err);
    }
  }

  // Surface a failure so BullMQ retries the whole job (its attempts/backoff policy applies). The
  // already-committed outputs stay (idempotency skips them on the retry).
  if (errors.length > 0) {
    throw errors[0] instanceof Error
      ? errors[0]
      : new Error(`derive failed: ${String(errors[0])}`);
  }
  return result;
}
