import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@ia-foss/db';
import { IdentifierSchema, INTERNAL_CALL_HEADER, internalCallBinding, verifyInternalCall } from '@ia-foss/core';
import type { ItemPushRunner } from '../export/itemPushJobs.js';
import { isHeldBack } from '../export/iaPush.js';

/**
 * Sending an item to archive.org for its owner — called ONLY by this archive's own web app, which
 * has already checked who the person is. Every request carries a short-lived signature covering
 * the exact request (core `internal-call`); without it the answer is 404.
 *
 *   GET  /internal/push-items/jobs?userId=…&identifier=…
 *   POST /internal/push-items/jobs              { identifier, userId, removeExtra? }
 *   POST /internal/push-items/jobs/:id/cancel   { userId }
 *
 * Only the item's owner may send it (it goes out under THEIR archive.org account), and only
 * while it is public here.
 */
const PURPOSE = 'push-items';

interface JobRow {
  id: string; identifier: string; requestedById: string; status: string; removeExtra: boolean;
  filesTotal: number; filesDone: number; filesFailed: number; filesRemoved: number;
  bytesTotal: bigint; bytesDone: bigint; note: string | null; createdAt: Date; finishedAt: Date | null;
}
const shape = (j: JobRow) => ({
  id: j.id, identifier: j.identifier, status: j.status, removeExtra: j.removeExtra,
  filesTotal: j.filesTotal, filesDone: j.filesDone, filesFailed: j.filesFailed, filesRemoved: j.filesRemoved,
  bytesTotal: j.bytesTotal.toString(), bytesDone: j.bytesDone.toString(), note: j.note,
  created: j.createdAt.toISOString(), finished: j.finishedAt?.toISOString() ?? null,
});

export function registerPushItemRoutes(app: FastifyInstance, ctx: { prisma: PrismaClient; runner: ItemPushRunner }): void {
  const { prisma, runner } = ctx;
  const trusted = (req: FastifyRequest, reply: FastifyReply): boolean => {
    const h = req.headers[INTERNAL_CALL_HEADER];
    const asked = internalCallBinding(req.method, req.url, req.method === 'GET' ? undefined : (req.body ?? {}));
    if (verifyInternalCall(Array.isArray(h) ? h[0] : h, PURPOSE, app.config.authSecret, Date.now(), asked)) return true;
    void reply.status(404).send({ error: 'Not found' });
    return false;
  };
  const fail = (reply: FastifyReply, status: number, error: string) => reply.status(status).send({ error });
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

  app.get('/internal/push-items/jobs', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const q = req.query as { userId?: string; identifier?: string };
    const userId = text(q.userId, 64);
    const identifier = text(q.identifier, 200);
    if (!userId || !identifier) return fail(reply, 400, 'Missing account or item.');
    const rows = await prisma.itemPushJob.findMany({
      where: { requestedById: userId, identifier },
      orderBy: { createdAt: 'desc' },
      take: 5,
    });
    return reply.send({ jobs: rows.map(shape) });
  });

  app.post('/internal/push-items/jobs', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const identifier = text(body.identifier, 200);
    const userId = text(body.userId, 64);
    if (!IdentifierSchema.safeParse(identifier).success || !userId) return fail(reply, 400, 'Missing account or item.');
    const item = await app.deps.repo.getItem(identifier);
    if (!item || item.createdById !== userId) return fail(reply, 404, 'No such item.');
    if (item.darkenedAt != null) return fail(reply, 409, 'This item is not available, so it cannot be sent.');
    if (item.visibility !== 'public') {
      return fail(reply, 409, 'Only public items can be sent to archive.org, where everything is public. Make this item public first.');
    }
    if (isHeldBack(item)) {
      return fail(reply, 409, 'Downloads of this item are limited to signed-in members here, so it cannot be sent to archive.org, where anyone could download it.');
    }
    if (!(await prisma.archiveOrgAccount.findUnique({ where: { userId }, select: { userId: true } }))) {
      return fail(reply, 409, 'Add your archive.org keys in your account settings first.');
    }
    const made = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'item-push-admission'}, 0))`;
      const active = await tx.itemPushJob.findMany({
        where: { status: { in: ['queued', 'running'] } },
        select: { identifier: true, requestedById: true },
      });
      if (active.some((j) => j.identifier === identifier)) return 'This item is already being sent.';
      if (active.filter((j) => j.requestedById === userId).length >= 3) {
        return 'You already have three items being sent. Wait for one to finish.';
      }
      return tx.itemPushJob.create({ data: { identifier, requestedById: userId, removeExtra: body.removeExtra === true } });
    });
    if (typeof made === 'string') return fail(reply, 409, made);
    runner.kick();
    return reply.status(201).send({ job: shape(made) });
  });

  app.post('/internal/push-items/jobs/:id/cancel', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const { id } = req.params as { id: string };
    const userId = text(((req.body ?? {}) as Record<string, unknown>).userId, 64);
    const job = await prisma.itemPushJob.findUnique({ where: { id } });
    if (!job || job.requestedById !== userId) return fail(reply, 404, 'Nothing is being sent under that name.');
    const queued = await prisma.itemPushJob.updateMany({
      where: { id, status: 'queued' },
      data: { status: 'canceled', finishedAt: new Date(), note: 'Stopped before it started.' },
    });
    let now = await prisma.itemPushJob.findUnique({ where: { id } });
    if (queued.count === 0 && now?.status === 'running') {
      runner.requestStop(id);
      now = await prisma.itemPushJob.findUnique({ where: { id } });
    }
    return reply.send({ job: now ? shape(now) : null });
  });
}
