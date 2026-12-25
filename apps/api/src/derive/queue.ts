import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';

/**
 * The "derive" queue (CONTRACT §6/§8, D24) — the wake-up/retry TRANSPORT for derivative generation.
 *
 * A successful ORIGINAL upload (ias3) enqueues one job here; the standalone worker (`worker.ts`)
 * consumes it and runs the applicable derivers. The durable source of truth for a derivation is the
 * `DeriveTask` catalog row (lease + fencing); this queue only carries the signal + BullMQ's retry/
 * backoff. Enqueue is BEST-EFFORT (fire-and-forget): a Redis outage must NEVER fail the upload's 200
 * — exactly how `RedisViewDedup` degrades to "not counted" rather than erroring (deps.ts / services.ts).
 */

/** The BullMQ queue name shared by the enqueue hook and the worker. */
export const DERIVE_QUEUE_NAME = 'derive';

/** The payload carried by a derive job — enough for the worker to locate the ORIGINAL file. */
export interface DeriveJobData {
  identifier: string;
  filename: string;
  /** Content address of the original at enqueue time; the worker skips if the file was since replaced. */
  sha256: string;
}

/**
 * Minimal queue port the enqueue hook depends on, so routes stay testable without Redis. The default
 * implementation is {@link BullmqDeriveQueue}; tests inject a fake (or leave it unset — see deps.ts).
 */
export interface DeriveQueue {
  enqueue(job: DeriveJobData): Promise<void>;
  /** Release the underlying connection (called from the Fastify `onClose` hook). */
  close(): Promise<void>;
}

/** Minimal logger shape (matches Fastify's `log` and `console`-ish sinks). */
interface Logger {
  warn(obj: unknown, msg?: string): void;
}

/**
 * BullMQ-backed {@link DeriveQueue}. The ioredis connection + BullMQ `Queue` are created LAZILY on the
 * first enqueue (via dynamic import), so merely constructing a server — or importing this module in a
 * test — opens no socket and pulls no native deps into the module graph. Mirrors the lazy
 * `RedisViewDedup`: nothing touches Redis until a derive is actually enqueued.
 */
export class BullmqDeriveQueue implements DeriveQueue {
  private queue: Queue<DeriveJobData> | null = null;
  private connection: Redis | null = null;
  private readonly redisUrl: string;

  constructor(redisUrl: string) {
    this.redisUrl = redisUrl;
  }

  private async ensureQueue(): Promise<Queue<DeriveJobData>> {
    if (this.queue) return this.queue;
    const { Queue } = await import('bullmq');
    const IORedisMod = await import('ioredis');
    const IORedis = IORedisMod.default ?? (IORedisMod as unknown as { Redis: typeof Redis }).Redis;
    // `maxRetriesPerRequest: null` is required by BullMQ for a shared connection; `lazyConnect` keeps
    // construction side-effect-free until the first command.
    this.connection = new IORedis(this.redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
      lazyConnect: true,
    });
    this.queue = new Queue<DeriveJobData>(DERIVE_QUEUE_NAME, { connection: this.connection });
    return this.queue;
  }

  async enqueue(job: DeriveJobData): Promise<void> {
    const queue = await this.ensureQueue();
    // A stable jobId dedups re-uploads of the SAME bytes at the same path: BullMQ drops an add whose
    // jobId already exists, so a retried/duplicate upload enqueues at most one derive. The NUL
    // separator cannot appear in an identifier/filename/hex-sha, so the components never collide.
    const jobId = `${job.identifier}\u0000${job.filename}\u0000${job.sha256}`;
    await queue.add('derive', job, {
      jobId,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: 100,
    });
  }

  async close(): Promise<void> {
    try {
      await this.queue?.close();
    } finally {
      await this.connection?.quit().catch(() => undefined);
      this.queue = null;
      this.connection = null;
    }
  }
}

/**
 * Fire-and-forget enqueue used by the ias3 upload hook. Best-effort by contract: a missing queue
 * (derive disabled / tests) is a no-op, and ANY error (Redis down, timeout) is swallowed with a warn
 * — the upload's 200 must never depend on the queue (mirrors `viewDedup.markView` degradation).
 */
export async function enqueueDerive(
  queue: DeriveQueue | undefined,
  job: DeriveJobData,
  log: Logger,
): Promise<void> {
  if (!queue) return;
  try {
    await queue.enqueue(job);
  } catch (err) {
    log.warn({ err, ...job }, 'derive enqueue failed (best-effort; upload unaffected)');
  }
}
