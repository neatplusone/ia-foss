import type { PrismaClient } from '@ia-foss/db';
import { openSecret } from '@ia-foss/core';
import type { BlobStore } from '../storage/blobStore.js';
import type { ItemRepository } from '../repo/types.js';
import type { FetchFn } from '../import/iaImport.js';
import { isHeldBack, pushItem, PushRefusedError } from './iaPush.js';

/** What a person's archive.org secret is sealed for (core `secret-box`). */
export const ARCHIVE_ORG_KEYS_PURPOSE = 'archive-org-keys';

/**
 * Items being sent to archive.org for their owners. Requests are rows in `items.item_push_job`;
 * this runner works through them ONE AT A TIME (politeness towards archive.org, bounded load
 * here). The route decides who may ask, before a row exists; the runner checks again that the
 * item is still public and still the requester's, because time passes while a job waits.
 */
export interface PushRunnerDeps {
  prisma: PrismaClient;
  repo: ItemRepository;
  blobStore: BlobStore;
  authSecret: string;
  log: { info: (o: unknown, m?: string) => void; warn: (o: unknown, m?: string) => void; error: (o: unknown, m?: string) => void };
  fetchImpl?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
}

const INTERRUPTED = 'Interrupted. Send it again to continue: files already there are skipped.';

export class ItemPushRunner {
  private working = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private readonly aborters = new Map<string, AbortController>();
  private readonly stopRequested = new Set<string>();

  constructor(private readonly deps: PushRunnerDeps) {}

  async recoverInterrupted(): Promise<void> {
    await this.deps.prisma.itemPushJob.updateMany({
      where: { status: 'running' },
      data: { status: 'failed', finishedAt: new Date(), note: INTERRUPTED },
    });
  }

  requestStop(id: string): void {
    this.stopRequested.add(id);
    this.aborters.get(id)?.abort();
  }

  kick(): void {
    if (this.working) return;
    this.working = true;
    let failed = false;
    void this.drain()
      .catch((err) => {
        failed = true;
        this.deps.log.error(err, 'item push runner stopped unexpectedly');
      })
      .finally(() => {
        this.working = false;
        if (failed && !this.retry) {
          this.retry = setTimeout(() => {
            this.retry = undefined;
            this.kick();
          }, 60_000);
          this.retry.unref?.();
        }
      });
  }

  /** For tests: run until the queue is empty. */
  async drain(): Promise<void> {
    for (;;) {
      await this.deps.prisma.itemPushJob.updateMany({
        where: { status: 'running' },
        data: { status: 'failed', finishedAt: new Date(), note: INTERRUPTED },
      });
      const next = await this.deps.prisma.itemPushJob.findFirst({ where: { status: 'queued' }, orderBy: { createdAt: 'asc' } });
      if (!next) return;
      const claimed = await this.deps.prisma.itemPushJob.updateMany({
        where: { id: next.id, status: 'queued' },
        data: { status: 'running', startedAt: new Date() },
      });
      if (claimed.count === 1) await this.runOne(next.id);
    }
  }

  private async runOne(id: string): Promise<void> {
    const { prisma, repo, log } = this.deps;
    const job = await prisma.itemPushJob.findUnique({ where: { id } });
    if (!job) return;
    const finish = (status: string, note: string | null) =>
      prisma.itemPushJob
        .update({ where: { id }, data: { status, note, finishedAt: new Date() } })
        .catch((err) => log.error(err, 'could not record the end of sending an item'));
    const aborter = new AbortController();
    this.aborters.set(id, aborter);
    // One item may not hold the queue for ever: a day at most, then it can be sent again to continue.
    const deadline = setTimeout(() => aborter.abort(), 24 * 3_600_000);
    deadline.unref?.();
    let tookTooLong = false;
    aborter.signal.addEventListener('abort', () => { tookTooLong = !this.stopRequested.has(id); }, { once: true });
    if (this.stopRequested.has(id)) aborter.abort();
    try {
      const item = await repo.getItem(job.identifier);
      if (!item || item.createdById !== job.requestedById) return void (await finish('failed', 'This item is no longer yours.'));
      if (item.darkenedAt != null) return void (await finish('failed', 'This item is not available.'));
      if (item.visibility !== 'public') {
        return void (await finish('failed', 'Only public items are sent to archive.org. This item is no longer public.'));
      }
      const row = await prisma.archiveOrgAccount.findUnique({ where: { userId: job.requestedById } });
      const secret = row ? openSecret(row.secretSealed, this.deps.authSecret, ARCHIVE_ORG_KEYS_PURPOSE) : null;
      if (!row || !secret) {
        return void (await finish('failed', 'Your archive.org keys are not saved here any more. Add them again in your account settings.'));
      }
      let failed = 0;
      const result = await pushItem(
        { blobStore: this.deps.blobStore, ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}) },
        item,
        { access: row.accessKey, secret },
        {
          removeExtra: job.removeExtra,
          signal: aborter.signal,
          // Time passes during a long send: look again before each file.
          stillAllowed: async () => {
            const now = await repo.getItem(job.identifier);
            if (!now || now.createdById !== job.requestedById) return 'Stopped: this item is no longer yours.';
            if (now.darkenedAt != null) return 'Stopped: this item is not available any more.';
            if (now.visibility !== 'public') return 'Stopped: this item is no longer public. Files already sent stay on archive.org.';
            if (isHeldBack(now)) return 'Stopped: downloads of this item are now limited to signed-in members.';
            const keys = await prisma.archiveOrgAccount.findUnique({ where: { userId: job.requestedById }, select: { accessKey: true } });
            if (!keys || keys.accessKey !== row.accessKey) return 'Stopped: the archive.org keys were removed or replaced.';
            return null;
          },
          ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
          onPlan: async (p) => {
            await prisma.itemPushJob.update({ where: { id }, data: { filesTotal: p.files, bytesTotal: BigInt(p.bytes) } });
          },
          onFile: async (o) => {
            if (o.status === 'failed' || o.status === 'remove-failed') failed += 1;
            await prisma.itemPushJob.update({
              where: { id },
              data: {
                ...(o.status === 'sent' || o.status === 'same' ? { filesDone: { increment: 1 } } : {}),
                ...(o.status === 'failed' || o.status === 'remove-failed' ? { filesFailed: { increment: 1 } } : {}),
                ...(o.status === 'removed' ? { filesRemoved: { increment: 1 } } : {}),
                bytesDone: { increment: BigInt(o.bytes) },
              },
            });
          },
        },
      );
      if (aborter.signal.aborted) return void (await finish(tookTooLong ? 'failed' : 'canceled', tookTooLong ? 'This took more than a day and was stopped. Send it again to continue: files already there are skipped.' : 'Stopped. Files already sent stay on archive.org.'));
      const firstProblem = result.outcomes.find((o) => o.reason)?.reason;
      const notes = [
        failed > 0 ? `${failed} ${failed === 1 ? 'file' : 'files'} could not be sent${firstProblem ? ` (${firstProblem})` : ''}.` : '',
        result.descriptionNote ?? '',
        result.created ? 'archive.org is now preparing the new item; it can take a few minutes to appear.' : '',
      ].filter(Boolean);
      await finish(failed > 0 ? 'failed' : 'done', notes.join(' ') || null);
    } catch (err) {
      if (aborter.signal.aborted) return void (await finish(tookTooLong ? 'failed' : 'canceled', tookTooLong ? 'This took more than a day and was stopped. Send it again to continue: files already there are skipped.' : 'Stopped. Files already sent stay on archive.org.'));
      if (err instanceof PushRefusedError) return void (await finish('failed', err.message));
      // never the raw error: it could quote a request
      log.warn({ job: id, kind: err instanceof Error ? err.name : 'unknown' }, 'sending an item to archive.org failed');
      await finish('failed', 'archive.org could not be reached. Try again in a while.');
    } finally {
      clearTimeout(deadline);
      this.aborters.delete(id);
      this.stopRequested.delete(id);
    }
  }
}
