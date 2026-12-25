import { PrismaClient } from '@ia-foss/db';
import type { QueueLock } from './itemImportJobs.js';

/**
 * "This process works the import queue", as a fact the database keeps: a Postgres advisory lock
 * held on a connection of its own (session locks belong to a connection, so this one is never
 * shared with the request pool). Postgres drops the lock the moment the process or its
 * connection goes away, so a process that died never blocks its successor, and a process that
 * is alive is never mistaken for one that died.
 *
 * `ensure()` answers "do I hold it?" and takes it when it is free. `watch()` asks every few
 * seconds; if the lock was held and is gone (the connection was replaced, or the database has not
 * answered for a minute), `onLost` is called so the work in progress stops before another process
 * can pick the same job up. One unanswered check is not that: see `ensure`.
 */
/** Checks in a row without an answer (every 10 s by default) before the lock is taken as gone. */
export const UNANSWERED_BEFORE_LOST = 6;

export class RunnerLock implements QueueLock {
  private client: PrismaClient | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private held = false;
  private unanswered = 0;

  constructor(
    private readonly databaseUrl: string,
    private readonly opts: { key?: readonly [number, number]; onLost?: () => void } = {},
  ) {}

  private connect(): PrismaClient {
    if (!this.client) {
      const url = new URL(this.databaseUrl);
      url.searchParams.set('connection_limit', '1'); // one connection: the one the lock lives on
      this.client = new PrismaClient({ datasourceUrl: url.toString() });
    }
    return this.client;
  }

  async ensure(): Promise<boolean> {
    const [a, b] = this.opts.key ?? IMPORT_QUEUE_KEY;
    let mine = false;
    try {
      // CASE fixes the order: the lock is asked for only when this connection does not hold it.
      const rows = await this.connect().$queryRaw<Array<{ had: boolean; held: boolean }>>`
        WITH mine AS (SELECT EXISTS (
          SELECT 1 FROM pg_locks
          WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid()
            AND classid = ${a}::bigint AND objid = ${b}::bigint AND objsubid = 2
        ) AS had)
        SELECT had, CASE WHEN had THEN true ELSE pg_try_advisory_lock(${a}::int, ${b}::int) END AS held
        FROM mine`;
      mine = rows[0]?.held === true;
      // Held a moment ago, and not on this connection now: the connection was replaced, and in
      // between another process may have held the queue and taken the work over. What was in
      // progress here must stop, even though the lock could be taken again just now.
      if (this.held && rows[0]?.had !== true) this.opts.onLost?.();
      this.unanswered = 0;
    } catch {
      // No answer says nothing about the lock: it lives on the connection, and a question that
      // timed out on a busy server leaves the connection (and the lock) where it was. Stopping a
      // long download for that would throw hours of copying away, so the work goes on, and only
      // when the database stays silent for several checks in a row is the lock taken as gone.
      // Until then nothing NEW is started (`false`), and what was held is still remembered.
      this.unanswered += 1;
      if (this.held && this.unanswered >= UNANSWERED_BEFORE_LOST) {
        this.held = false;
        this.opts.onLost?.();
      }
      return false;
    }
    this.held = mine;
    return mine;
  }

  /** Keep checking (which also keeps the connection in use, so it is not closed for idling). */
  watch(everyMs = 10_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.ensure(), everyMs);
    this.timer.unref?.();
  }

  async release(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.held = false;
    const client = this.client;
    this.client = undefined;
    await client?.$disconnect();
  }
}

/**
 * "IAFS", item import queue. These locks are per DATABASE, and an install may keep both engines in
 * one database, so the second number must be unique across both: 1 = website imports and 3 = page
 * saves (services/web: backfill_jobs.py, savejobs.py), 2 = this. A number used twice silently stops
 * one of the queues.
 */
export const IMPORT_QUEUE_KEY = [0x49414653, 2] as const;
