import type { PrismaClient } from '@ia-foss/db';
import type { Visibility } from '@ia-foss/core';
import type { BlobStore } from '../storage/blobStore.js';
import type { ItemRepository } from '../repo/types.js';
import type { DeriveQueue } from '../derive/queue.js';
import { enqueueDerive } from '../derive/queue.js';
import {
  fetchIaMetadata,
  planImport,
  runImport,
  IaItemNotFoundError,
  IaRateLimitedError,
  MAX_IMPORT_FILES,
  NotYourItemError,
  type FetchFn,
  type FileOutcome,
} from './iaImport.js';
import { QuotaExceededError } from '../repo/types.js';
import { DownloadMeter } from './downloadMeter.js';
import { IaAccountNotFoundError, listAccountUploads } from './iaAccount.js';
import { settleAccountImport, sortUploads, type ReservedNames } from './accountImports.js';
import { RESERVED_IDENTIFIERS } from '../routes/ias3.js';
import { changeCollection } from '../repo/itemAdmin.js';
import { recordCollections } from './collectionRecords.js';
import { removePartials, sweepPartials } from './partialDownloads.js';

/**
 * Imports of archive.org items started from the web page. Requests are rows in
 * `items.item_import_job`; this runner works through them ONE AT A TIME inside the items service
 * (politeness towards archive.org, and a bounded load on this server). Progress is written to the
 * row as files settle. Nothing here decides who may import — the route does, before a row exists.
 *
 * A restart does not end an import. When the service is asked to stop (a deploy), the download in
 * progress is broken off and the job goes back to the head of the queue (`shutdown`); when the
 * service dies, the job is still marked running and the next start puts it back (`requeueCutOff`).
 * Either way it then runs again by itself: files already copied are skipped, so only the file(s)
 * that were arriving are fetched again, and its note says "Carried on after a restart at …".
 * A job that is cut off MAX_RESUMES times in a row without one more file arriving is failed
 * instead of being tried for ever. The count lives in the note (see `resumedNote`): there is no
 * column for it.
 *
 * One process works the queue. `deps.lock`, when given, is how that is known (a database lock
 * held for as long as the process lives): without it this runner neither puts jobs back nor
 * starts any. A stop asked for by a person is written to the row at once by the route and is
 * never overwritten here, so it also holds across a restart.
 *
 * How a job ends (`status`, with `note` saying it in words):
 *   done        every file is here (files larger than this archive accepts are named in the note)
 *   incomplete  the import ran to its end but some files could not be fetched. The note's first
 *               line says how many; each further line is `file name: why` (at most
 *               MAX_LISTED_FILES, then "and N more"). Starting the same import again fetches
 *               only those.
 *   failed      it could not run, or stopped early (storage limit, cut off too many times)
 *   canceled    stopped by a person
 */
export const MAX_LISTED_FILES = 100;

/** How many times in a row a job may be cut off by a restart without one more file arriving. */
export const MAX_RESUMES = 6;
export const GAVE_UP_NOTE =
  `Cut off by a restart ${MAX_RESUMES} times in a row without getting any further. ` +
  'Start it again to continue: files already copied are kept.';
const RESUMED = /Carried on after (?:a restart|(\d+) restarts in a row, the latest) at \d\d:\d\d UTC\.( Copying again\.)?/;

/**
 * The note of a job that carried on by itself. `count` = restarts in a row that cut it off with
 * nothing new copied in between; 0 = it has copied something since (said as "Copying again.").
 */
export function resumedNote(count: number, at: Date): string {
  const when = `${at.toISOString().slice(11, 16)} UTC`;
  if (count <= 0) return `Carried on after a restart at ${when}. Copying again.`;
  if (count === 1) return `Carried on after a restart at ${when}.`;
  return `Carried on after ${count} restarts in a row, the latest at ${when}.`;
}

/** What a note says about carrying on: the sentence itself and its count; null when it says nothing. */
export function readResumed(note: string | null): { text: string; count: number } | null {
  const m = RESUMED.exec(note ?? '');
  if (!m) return null;
  return { text: m[0].replace(/ Copying again\.$/, ''), count: m[2] ? 0 : m[1] ? Number.parseInt(m[1], 10) : 1 };
}

/** Says whether this process is the one that works the queue (see runnerLock.ts). */
export interface QueueLock {
  ensure(): Promise<boolean>;
  release(): Promise<void>;
}

/** Why one file is not here, in words for the person who asked for the import. */
export function whyNotFetched(o: Pick<FileOutcome, 'status' | 'reason' | 'rateLimited' | 'httpStatus'>): string {
  if (o.rateLimited) return 'archive.org kept asking to slow down';
  if (o.status === 'rejected') return 'it arrived damaged';
  if (o.httpStatus === 404 || o.httpStatus === 410) return 'archive.org no longer has it';
  if (o.httpStatus === 401 || o.httpStatus === 403) return 'archive.org does not let it be downloaded';
  if (o.httpStatus !== undefined) return `archive.org answered with an error (${o.httpStatus})`;
  if (/quota|storage/i.test(o.reason ?? '')) return 'the storage limit of this account was reached';
  if (/timeout|timed out|abort/i.test(o.reason ?? '')) return 'the download took too long';
  return 'the download broke off';
}

/** The note of a job that ended with files missing: a summary line, then one line per file. */
export function missingFilesNote(
  missing: Array<{ name: string; why: string }>,
  filesTotal: number,
  opts: { gaveUpRateLimited?: boolean; tooLarge?: number } = {},
): string {
  const n = missing.length;
  const head =
    `${n.toLocaleString('en-US')} of ${filesTotal.toLocaleString('en-US')} ${filesTotal === 1 ? 'file' : 'files'} could not be fetched` +
    (opts.gaveUpRateLimited ? ': archive.org kept asking to slow down, so the import stopped asking. Try again later' : '') +
    '. Everything else is here; fetching the missing ones downloads only those.' +
    (opts.tooLarge ? ` ${opts.tooLarge.toLocaleString('en-US')} more were left out: larger than this archive accepts.` : '');
  const sorted = [...missing].sort((a, b) => a.name.localeCompare(b.name));
  const lines = sorted.slice(0, MAX_LISTED_FILES).map((m) => `${m.name.replace(/\s+/g, ' ')}: ${m.why}`);
  if (n > MAX_LISTED_FILES) lines.push(`and ${(n - MAX_LISTED_FILES).toLocaleString('en-US')} more`);
  return [head, ...lines].join('\n');
}

export interface ImportRunnerDeps {
  prisma: PrismaClient;
  repo: ItemRepository;
  blobStore: BlobStore;
  deriveQueue?: DeriveQueue;
  /** Largest single file to copy (0 = no limit) and the per-account storage limit (0 = none). */
  maxUploadBytes: number;
  maxStorageBytesPerUser: number;
  /** The operator's `IA_IMPORT_COLLECTIONS` choice: record the collections an imported item names. */
  recordCollections?: boolean;
  log: { info: (o: unknown, m?: string) => void; warn: (o: unknown, m?: string) => void; error: (o: unknown, m?: string) => void };
  fetchImpl?: FetchFn;
  /** For tests: how waits are spent, and how long a "slow down" is sat out (see runImport). */
  sleep?: (ms: number) => Promise<void>;
  patienceMs?: number;
  /** Test seam: how long a download may receive nothing before it is cut and asked for again. */
  stallMs?: number;
  /** Item names that cannot exist here; account imports skip them. Default: the upload API's list. */
  reservedNames?: ReservedNames;
  /** For tests: page size and ceiling of the list of an account's uploads. */
  accountPageSize?: number;
  accountListLimit?: number;
  /** Only the process holding this works the queue. Absent (tests): this runner always does. */
  lock?: QueueLock;
  /** For tests: how often a running job looks whether a person stopped it (ms). */
  stopPollMs?: number;
  /**
   * Where downloads in progress are kept, so a file that was cut off carries on from where it
   * stopped (partialDownloads.ts). Must outlive a restart. Absent: every try starts a file over.
   */
  partialDir?: string;
  /** Test seam: how much more of a file counts as getting further (default FURTHER_BYTES). */
  furtherBytes?: number;
}

/**
 * A file's part on disk being this much longer than it was when the job was last cut off counts
 * as getting further, like a whole file landing does: the job is then not one of those cut off
 * again and again in the same place. Bytes that merely arrive do not count: a part that is
 * started over (the server sent the whole file again, the part was wrong or too large) has to
 * grow past where it was before.
 */
export const FURTHER_BYTES = 8 * 1024 * 1024;

export class ItemImportRunner {
  private working = false;
  private draining: Promise<void> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  /** The service is stopping: what is running goes back to the queue, nothing new starts. */
  private stopping = false;
  /** The queue is no longer this process's: stop, and record nothing about what was running. */
  private lost = false;
  private readonly stopRequested = new Set<string>();
  /** What the last look at the queue lock said (the daily sweep goes by it, without asking). */
  private heldQueue = false;
  private sweeper: ReturnType<typeof setInterval> | undefined;
  private readonly aborters = new Map<string, AbortController>();

  constructor(private readonly deps: ImportRunnerDeps) {}

  private async holdsQueue(): Promise<boolean> {
    const mine = this.deps.lock ? await this.deps.lock.ensure().catch(() => false) : true;
    if (mine) this.lost = false;
    this.heldQueue = mine;
    return mine;
  }

  /**
   * Put jobs a previous process left "running" back in the queue. Call once at start-up. Does
   * nothing (and says so with `false`) when another process works the queue.
   */
  async recoverInterrupted(): Promise<boolean> {
    const mine = await this.holdsQueue();
    this.sweepDaily();
    if (!mine) return false;
    await this.requeueCutOff();
    return true;
  }

  /**
   * Parts of downloads nobody came back for (the file went away, the import never ran again):
   * removed now and once a day, by the process that works the queue only.
   */
  private sweepDaily(): void {
    const dir = this.deps.partialDir;
    if (!dir || this.sweeper || this.stopping) return;
    const sweep = (): void => {
      if (this.heldQueue) void sweepPartials(dir);
    };
    sweep();
    this.sweeper = setInterval(sweep, 24 * 3_600_000);
    this.sweeper.unref?.();
  }

  /**
   * Everything marked as in progress while this runner (the only one) has nothing in progress
   * was cut off: by the previous process ending, or because its end could not be recorded. Back
   * in the queue it goes; it has the oldest date of all waiting jobs, so it runs first.
   */
  private async requeueCutOff(): Promise<void> {
    const { prisma } = this.deps;
    const cutOff = await prisma.itemImportJob.findMany({
      where: { status: 'running' },
      orderBy: { createdAt: 'asc' },
      select: { id: true, note: true, accountImportId: true },
    });
    const now = new Date();
    for (const job of cutOff) {
      const before = readResumed(job.note);
      const count = (before?.count ?? 0) + 1;
      if (count > MAX_RESUMES) {
        await prisma.itemImportJob.updateMany({
          where: { id: job.id, status: 'running' },
          data: { status: 'failed', finishedAt: now, note: GAVE_UP_NOTE },
        });
        if (job.accountImportId) await settleAccountImport(prisma, job.accountImportId);
        continue;
      }
      await prisma.itemImportJob.updateMany({
        where: { id: job.id, status: 'running' },
        data: { status: 'queued', note: resumedNote(count, now) },
      });
    }
    // Asking archive.org for a list changes nothing here, so an interrupted one is simply asked again.
    await prisma.accountImport.updateMany({ where: { status: 'listing' }, data: { status: 'queued' } });
  }

  /** Ask a running job to stop after the file it is on. */
  requestStop(id: string): void {
    this.stopRequested.add(id);
    this.aborters.get(id)?.abort();
  }

  /**
   * The service is stopping (a deploy, a restart). Nothing new is started; the download in
   * progress is broken off and its job put back in the queue, where the next start finds it.
   * Waits at most `graceMs` for that; a job still busy then is found "running" at the next
   * start and put back all the same.
   */
  async shutdown(graceMs = 6000): Promise<void> {
    this.stopping = true;
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
    if (this.retry) clearTimeout(this.retry);
    this.retry = undefined;
    for (const a of this.aborters.values()) a.abort();
    let ended = !this.draining;
    if (this.draining) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      ended = await Promise.race([
        this.draining.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), graceMs);
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    if (ended) await this.deps.lock?.release().catch(() => undefined);
  }

  /**
   * The queue is no longer this process's (its database lock is gone, so another process may be
   * working it). Whatever is running here stops at once and records nothing: the job is the
   * other process's to put back.
   */
  abandon(): void {
    this.lost = true;
    this.heldQueue = false;
    for (const a of this.aborters.values()) a.abort();
  }

  private lookAgainIn(ms: number): void {
    if (this.retry || this.stopping) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.kick();
    }, ms);
    this.retry.unref?.();
  }

  /** Start working through the queue unless already doing so. Never throws. */
  kick(): void {
    if (this.working || this.stopping) return;
    this.working = true;
    let failed = false;
    this.draining = this.drain()
      .catch((err) => {
        failed = true;
        this.deps.log.error(err, 'item import runner stopped unexpectedly');
      })
      .finally(() => {
        this.working = false;
        // Something went wrong mid-queue (the database was away, say): look again in a while
        // instead of leaving waiting imports until the next request or restart.
        if (failed) this.lookAgainIn(60_000);
      });
  }

  /** For tests: run until the queue is empty. */
  async drain(): Promise<void> {
    for (;;) {
      if (this.stopping) return;
      if (!(await this.holdsQueue())) {
        // Another process works the queue. Look again later: it may be gone by then.
        this.lookAgainIn(30_000);
        return;
      }
      // This runner does one import at a time, so anything still marked running here is a
      // leftover whose end could not be recorded. Back in the queue, or its owner could never
      // start another.
      await this.requeueCutOff();
      // Accounts waiting for their list of uploads come first: it is quick, and it is what tells
      // the people waiting how much there is to do.
      const account = await this.deps.prisma.accountImport.findFirst({
        where: { status: 'queued' },
        orderBy: { checkStartedAt: 'asc' },
      });
      if (this.stopping) return; // asked to stop while reading the queue: claim nothing
      if (account) {
        const mine = await this.deps.prisma.accountImport.updateMany({
          where: { id: account.id, status: 'queued' },
          data: { status: 'listing' },
        });
        if (mine.count === 1) await this.listAccount(account.id);
        continue;
      }
      const next = await this.deps.prisma.itemImportJob.findFirst({
        where: { status: 'queued' },
        orderBy: { createdAt: 'asc' },
      });
      if (!next) {
        // Nothing waiting: close any account import whose last item ended without it being recorded.
        const open = await this.deps.prisma.accountImport.findMany({ where: { status: 'importing' }, select: { id: true } });
        for (const a of open) await settleAccountImport(this.deps.prisma, a.id);
        return;
      }
      if (this.stopping) return;
      // Claim it; a cancel that landed in between leaves count 0 and the job is skipped.
      const claimed = await this.deps.prisma.itemImportJob.updateMany({
        where: { id: next.id, status: 'queued' },
        data: { status: 'running', startedAt: next.startedAt ?? new Date() },
      });
      if (claimed.count === 1) await this.runOne(next.id);
      if (this.lost) {
        // What was running is left as it is. If the queue is (again) this process's at the next
        // look, it is put back like any job that was cut off.
        this.lookAgainIn(5000);
        return;
      }
    }
  }

  /**
   * One check of an account: ask archive.org what it uploaded, queue an item import for each
   * upload that is not here, and count. The row is already marked `listing`.
   */
  private async listAccount(id: string): Promise<void> {
    const { prisma, log } = this.deps;
    const row = await prisma.accountImport.findUnique({ where: { id } });
    if (!row) return;
    const end = (status: string, note: string) =>
      prisma.accountImport
        .updateMany({ where: { id, status: 'listing' }, data: { status, note, finishedAt: new Date() } })
        .catch((err) => log.error(err, 'could not record the end of an account import'));
    const aborter = new AbortController();
    this.aborters.set(id, aborter);
    try {
      if (this.stopRequested.has(id) || this.stopping || this.lost) aborter.abort();
      const listing = await listAccountUploads(row.handle, {
        ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
        ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
        ...(this.deps.patienceMs != null ? { patienceMs: this.deps.patienceMs } : { patienceMs: 15 * 60_000 }),
        ...(this.deps.accountPageSize ? { pageSize: this.deps.accountPageSize } : {}),
        ...(this.deps.accountListLimit ? { limit: this.deps.accountListLimit } : {}),
        signal: aborter.signal,
        onSlowDown: (waitMs) => {
          const until = new Date(Date.now() + waitMs).toISOString().slice(11, 16);
          void prisma.accountImport
            .updateMany({
              where: { id, status: 'listing' },
              data: { note: `archive.org asked to slow down. Waiting until ${until} UTC, then carrying on.` },
            })
            .catch(() => undefined);
        },
      });
      const sorted = await sortUploads(
        prisma, listing.uploads, { userId: row.requestedById, staff: row.asStaff }, this.deps.reservedNames ?? RESERVED_IDENTIFIERS,
      );
      const common = {
        requestedById: row.requestedById, asStaff: row.asStaff, originalsOnly: row.originalsOnly,
        visibility: row.visibility, accountImportId: id, intoCollection: row.intoCollection,
      };
      const now = new Date();
      // Queue and count in one step, under the same lock as every other admission: a person
      // stopping the import meanwhile leaves nothing half-queued.
      const queued = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'item-import-admission'}, 0))`;
        const still = await tx.accountImport.updateMany({
          where: { id, status: 'listing' },
          data: {
            status: 'importing', found: listing.uploads.length, listed: listing.total,
            alreadyHere: sorted.alreadyHere, imported: 0, missing: sorted.cannot.length,
            cutShort: listing.cutShort, lastCheckedAt: now, note: null,
          },
        });
        if (still.count !== 1) return false; // stopped while the list was arriving
        const busy = new Set(
          (await tx.itemImportJob.findMany({ where: { status: { in: ['queued', 'running'] } }, select: { identifier: true } }))
            .map((j) => j.identifier),
        );
        const fresh = sorted.toImport.filter((u) => !busy.has(u.identifier));
        if (fresh.length < sorted.toImport.length) {
          await tx.accountImport.update({
            where: { id },
            data: { alreadyHere: sorted.alreadyHere + sorted.toImport.length - fresh.length },
          });
        }
        // archive.org lists newest first; import oldest first, so a later check finds the rest.
        const rows = [...fresh].reverse();
        for (let i = 0; i < rows.length; i += 1000) {
          await tx.itemImportJob.createMany({
            data: rows.slice(i, i + 1000).map((u, k) => ({
              ...common, identifier: u.identifier, createdAt: new Date(now.getTime() + i + k),
            })),
          });
        }
        // On the record as not imported, with the reason, without ever being attempted.
        if (sorted.cannot.length > 0) {
          await tx.itemImportJob.createMany({
            data: sorted.cannot.map((c) => ({
              ...common, identifier: c.identifier.slice(0, 200), status: 'failed', note: `${c.why.charAt(0).toUpperCase()}${c.why.slice(1)}.`,
              createdAt: now, finishedAt: now,
            })),
          });
        }
        return true;
      }, { timeout: 120_000, maxWait: 30_000 });
      if (queued) await settleAccountImport(prisma, id);
    } catch (err) {
      if (this.lost) {
        // not this process's to record
      } else if (this.stopping && !this.stopRequested.has(id)) {
        // The service is stopping: asked again at the next start.
        await prisma.accountImport
          .updateMany({ where: { id, status: 'listing' }, data: { status: 'queued', note: null } })
          .catch((e) => log.error(e, 'could not put an account import back in the queue'));
      } else if (aborter.signal.aborted) {
        await end('canceled', 'Stopped before anything was copied.');
      } else if (err instanceof IaAccountNotFoundError) {
        await end('failed', 'archive.org has no account with that name.');
      } else if (err instanceof IaRateLimitedError) {
        await end('failed', 'archive.org is asking everyone to slow down right now, so its list of uploads could not be read. Nothing was copied. Check again later.');
      } else {
        log.warn(err, 'could not list the uploads of an archive.org account');
        await end('failed', 'archive.org did not send the list of uploads. Nothing was copied. Check again in a moment.');
      }
    } finally {
      this.stopRequested.delete(id);
      this.aborters.delete(id);
    }
  }

  /**
   * An item import that belongs to an account import has ended. `why` = the rest must not be
   * started either (the storage limit was reached, or archive.org keeps asking to slow down).
   */
  private async childEnded(accountImportId: string, why: 'quota' | 'slow-down' | undefined): Promise<void> {
    const { prisma } = this.deps;
    if (why) {
      const marked = await prisma.accountImport.updateMany({
        where: { id: accountImportId, status: 'importing', stoppedWhy: null },
        data: { stoppedWhy: why },
      });
      if (marked.count === 1) {
        await prisma.itemImportJob.updateMany({
          where: { accountImportId, status: 'queued' },
          data: {
            status: 'canceled',
            finishedAt: new Date(),
            note: why === 'quota'
              ? 'Not started: the storage limit of this account was reached.'
              : 'Not started: archive.org kept asking to slow down.',
          },
        });
      }
    }
    await settleAccountImport(prisma, accountImportId);
  }

  private async runOne(id: string): Promise<void> {
    const { prisma, repo, blobStore, log } = this.deps;
    const job = await prisma.itemImportJob.findUnique({ where: { id } });
    if (!job) return;
    // Set when an account import must not start its remaining items.
    let stopRest: 'quota' | 'slow-down' | undefined;
    // Notes written while running go one after another, and the final one waits for them: a
    // late "waiting" note must never replace the note that says how the import ended.
    let noteWrites: Promise<unknown> = Promise.resolve();
    // This job carried on after a restart: its note goes on saying so (and how many times in a
    // row) until something new has been copied, because the next start counts from that note.
    const resumed = readResumed(job.note);
    let copiedSince = resumed?.count === 0;
    // Shown while the whole import waits because archive.org asked it to slow down.
    let waitingNote: string | null = null;
    const writeNote = (): void => {
      const note = !resumed
        ? waitingNote
        : copiedSince
          ? (waitingNote ?? `${resumed.text} Copying again.`)
          : [resumed.text, waitingNote].filter(Boolean).join(' ');
      noteWrites = noteWrites.then(() =>
        prisma.itemImportJob.updateMany({ where: { id, status: 'running' }, data: { note } }).catch(() => undefined),
      );
    };
    // Only ever from "running": a stop a person asked for is already on the row and stays there.
    const finish = async (status: string, note: string | null) => {
      await noteWrites;
      await prisma.itemImportJob
        .updateMany({ where: { id, status: 'running' }, data: { status, note, finishedAt: new Date(), activeFiles: [] } })
        .catch((err) => log.error(err, 'could not record the end of an item import'));
    };
    // The service is stopping: back in the queue (it is the oldest there, so it runs first).
    const putBack = async () => {
      await noteWrites;
      const note = resumed && !copiedSince ? resumed.text : resumedNote(0, new Date());
      await prisma.itemImportJob
        .updateMany({ where: { id, status: 'running' }, data: { status: 'queued', note, activeFiles: [] } })
        .catch((err) => log.error(err, 'could not put an item import back in the queue'));
    };
    const stoppedByPerson = () => this.stopRequested.has(id);
    let planned: ReturnType<typeof planImport> | undefined;
    const aborter = new AbortController();
    // The stop of a person is written to the row by the route; look for it there as well, so it
    // is seen whichever process took the request.
    const stopPoll = setInterval(() => {
      void prisma.itemImportJob
        .findUnique({ where: { id }, select: { status: true } })
        .then((now) => {
          if (now?.status === 'canceled' && this.aborters.get(id) === aborter) this.requestStop(id);
        })
        .catch(() => undefined);
    }, this.deps.stopPollMs ?? 3000);
    stopPoll.unref?.();
    let tick: ReturnType<typeof setInterval> | undefined;
    try {
      this.aborters.set(id, aborter);
      if (this.stopRequested.has(id) || this.stopping || this.lost) aborter.abort();
      const meta = await fetchIaMetadata(job.identifier, {
        ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
        ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
        signal: aborter.signal,
      });
      const plan = planImport(meta, { originalsOnly: job.originalsOnly });
      planned = plan;
      if (plan.files.length > MAX_IMPORT_FILES) {
        await finish('failed', `That item has more files than can be imported at once (${MAX_IMPORT_FILES.toLocaleString('en-US')}).`);
        return;
      }
      let overLimit = false;
      await prisma.itemImportJob.update({
        where: { id },
        data: { filesTotal: plan.files.length, bytesTotal: BigInt(plan.totalBytes) },
      });

      let done = 0;
      let failed = 0;
      let bytes = 0n;
      let tooLarge = 0;
      let lastWrite = 0;
      let arriving = 0; // bytes of files still being downloaded
      // Which files are downloading now, and how fast: shown on the import page.
      const meter = new DownloadMeter(
        new Map(plan.files.map((f) => {
          const n = f.size != null ? Number.parseInt(f.size, 10) : Number.NaN;
          return [f.name, Number.isFinite(n) && n >= 0 ? n : null] as const;
        })),
      );
      // Every progress write goes through the same queue as the notes, in order, and only while the
      // import is still running: an older snapshot can never land on a newer one or on the end.
      const saveProgress = (): void => {
        lastWrite = Date.now();
        const data = { filesDone: done, filesFailed: failed, bytesDone: bytes + BigInt(Math.max(0, arriving)), activeFiles: meter.active() as never };
        noteWrites = noteWrites.then(() =>
          prisma.itemImportJob.updateMany({ where: { id, status: 'running' }, data }).catch(() => undefined),
        );
      };
      // Also every few seconds, so a file that has finished leaves the list and a download that has
      // gone quiet shows its speed falling, even when nothing else happens.
      tick = setInterval(saveProgress, 5000);
      tick.unref?.();
      // How long each file's part was when this run took it up (where the last one was cut off).
      const partAtStart = new Map<string, number>();
      const missing: Array<{ name: string; why: string }> = [];
      const result = await runImport(
        plan,
        { repo, blobStore },
        {
          concurrency: 2,
          createdById: job.requestedById,
          visibility: job.visibility as Visibility,
          ...(this.deps.maxUploadBytes > 0 ? { maxBytesPerFile: this.deps.maxUploadBytes } : {}),
          ...(this.deps.maxStorageBytesPerUser > 0
            ? { quota: { userId: job.requestedById, cap: this.deps.maxStorageBytesPerUser } }
            : {}),
          ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
          ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
          ...(this.deps.patienceMs != null ? { patienceMs: this.deps.patienceMs } : {}),
          // Checked again now: the item may have been created by someone else while this waited.
          ...(job.asStaff ? {} : { mustBeOwnedBy: job.requestedById }),
          signal: aborter.signal,
          // No deadline per file: one that goes quiet, or only trickles, is cut and carried on
          // from where it stopped (see stallMs / slowMinBytes), so a slow but moving one finishes.
          ...(this.deps.stallMs != null ? { stallMs: this.deps.stallMs } : {}),
          // Shown while a large file is still arriving, so "slow" can be told from "stuck".
          ...(this.deps.partialDir ? { partialDir: this.deps.partialDir } : {}),
          onResumed: (already, name) => void partAtStart.set(name, already),
          // More of a large file is on disk than last time: this is not the same spot again.
          onPartial: (name, onDisk) => {
            if (!resumed || copiedSince) return;
            if (onDisk - (partAtStart.get(name) ?? 0) < (this.deps.furtherBytes ?? FURTHER_BYTES)) return;
            copiedSince = true;
            writeNote();
          },
          onBytes: (delta, name) => {
            arriving += delta;
            meter.bytes(name, delta);
            if (delta > 0 && Date.now() - lastWrite > 1500) saveProgress();
          },
          // Once the storage limit is reached nothing further is downloaded.
          shouldStop: () => overLimit || this.stopRequested.has(id),
          onSlowDown: (waitMs) => {
            const until = new Date(Date.now() + waitMs).toISOString().slice(11, 16);
            waitingNote = `archive.org asked to slow down. Waiting until ${until} UTC, then carrying on.`;
            writeNote();
          },
          onOutcome: (o) => {
            meter.done(o.name);
            if (o.status === 'errored' && /quota|storage/i.test(o.reason ?? '')) overLimit = true;
            if (o.status === 'errored' || o.status === 'rejected') {
              failed += 1;
              if (o.reason !== 'stopped') missing.push({ name: o.name, why: whyNotFetched(o) });
            } else done += 1;
            if (o.status === 'skipped-too-large') tooLarge += 1;
            // Already here (copied before a restart, or by an earlier import): part of the total.
            if (o.status === 'skipped') bytes += BigInt(o.size ?? 0);
            if (o.status === 'imported' || o.status === 'unverified-imported') {
              bytes += BigInt(o.size ?? 0);
              if (waitingNote || (resumed && !copiedSince)) {
                waitingNote = null; // downloads are getting through again
                copiedSince = true;
                writeNote();
              }
            }
            if (Date.now() - lastWrite > 1500) saveProgress();
          },
        },
      );
      clearInterval(tick);
      await noteWrites; // nothing queued earlier may land after this
      await prisma.itemImportJob.update({
        where: { id },
        data: { filesDone: done, filesFailed: failed, bytesDone: bytes, activeFiles: [] },
      });
      // The collections the item names: any that is not here yet is recorded with archive.org's
      // title for it, so it reads as a name and its link leads somewhere. Done while the import is
      // still shown as running, for an import that ran to its end, and never fails it.
      if (this.deps.recordCollections && !this.lost && !this.stopping && !stoppedByPerson() && !overLimit) {
        const made = await recordCollections(repo, plan.mapped.metadata['collection'] ?? [], {
          createdById: job.requestedById,
          visibility: job.visibility as Visibility,
          reserved: RESERVED_IDENTIFIERS,
          signal: aborter.signal,
          ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
          ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
        }).catch(() => [] as string[]);
        if (made.length > 0) log.info({ identifier: result.identifier, made }, 'recorded the collections of an imported item');
      }
      if (this.lost) {
        return; // another process may be running this job now: it is not ours to record
      } else if (stoppedByPerson()) {
        await finish('canceled', 'Stopped. The files copied so far are kept.');
      } else if (this.stopping) {
        await putBack();
        return;
      } else if (overLimit) {
        stopRest = 'quota';
        await finish(
          'failed',
          `The storage limit of this account was reached: ${failed.toLocaleString('en-US')} ${failed === 1 ? 'file was' : 'files were'} not copied. The files copied so far are kept.`,
        );
      } else if (failed > 0) {
        // Ran to its end with holes: say so, and say which. The full list goes to the log too.
        log.warn({ identifier: result.identifier, missing }, 'item import finished with files missing');
        if (result.gaveUpRateLimited) stopRest = 'slow-down';
        await finish(
          'incomplete',
          missingFilesNote(missing, plan.files.length, { gaveUpRateLimited: result.gaveUpRateLimited, tooLarge }),
        );
      } else {
        await finish('done', tooLarge > 0 ? `${tooLarge} file(s) were left out: larger than this archive accepts.` : null);
        // Pictures, previews, waveforms and the like are made from the originals, as after an
        // upload, but only now: the import ran to its end and every file is here. Asked for any
        // earlier, a waveform would be drawn for a track whose archive.org waveform was still on
        // its way; and an import that stopped part-way (stopped, out of room, files missing or left
        // out) starts none of this, so a half-copied item is not worked on. Importing it again to
        // its end does. Read back from the item, so files copied before a restart are included.
        if (tooLarge === 0) {
          const whole = await repo.getItem(result.identifier).catch(() => null);
          for (const [filename, file] of whole?.files ?? []) {
            const rev = file.currentRevision;
            if (rev && rev.state === 'complete' && rev.source === 'original') {
              await enqueueDerive(this.deps.deriveQueue, { identifier: result.identifier, filename, sha256: rev.sha256 }, log as never);
            }
          }
        }
      }
      // The collection an administrator chose for this import. Never fails the import itself.
      if (job.intoCollection && !this.stopRequested.has(id)) {
        for (const collection of job.intoCollection.split(',').filter(Boolean)) {
          const put = await changeCollection(prisma, {
            actorId: job.requestedById, collection, action: 'add', identifiers: [result.identifier],
          }).catch((err) => ({ ok: false as const, status: 500, error: String(err) }));
          if (!put.ok || put.refused.length > 0) {
            log.warn({ identifier: result.identifier, collection, put }, 'imported item was not added to a chosen collection');
          }
        }
      }
    } catch (err) {
      if (this.lost) return;
      if (this.stopping && !stoppedByPerson()) {
        await putBack();
        return;
      }
      const note =
        err instanceof IaItemNotFoundError
          ? 'archive.org has no item with that name.'
          : err instanceof IaRateLimitedError
            ? 'archive.org is asking everyone to slow down right now, so the import could not begin. Nothing was copied. Try again later.'
          : err instanceof NotYourItemError
            ? 'An item with that name now exists here and belongs to someone else. Nothing was changed.'
            : err instanceof QuotaExceededError
              ? 'The storage limit of this account was reached.'
              : `The import could not run: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`;
      if (err instanceof IaRateLimitedError) stopRest = 'slow-down';
      if (err instanceof QuotaExceededError) stopRest = 'quota';
      await finish('failed', note);
    } finally {
      clearInterval(stopPoll);
      clearInterval(tick);
      // Stopped by a person: they are not coming back for the rest, so what was half-way is
      // not kept (it would take up room that counts towards nobody's limit).
      if (stoppedByPerson() && this.deps.partialDir && planned) {
        await removePartials(this.deps.partialDir, planned.mapped.identifier, planned.files);
      }
      this.stopRequested.delete(id);
      this.aborters.delete(id);
      if (job.accountImportId && !this.lost) {
        await this.childEnded(job.accountImportId, stopRest).catch((err) =>
          log.error(err, 'could not bring an account import up to date'),
        );
      }
    }
  }
}
