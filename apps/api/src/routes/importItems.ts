import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@ia-foss/db';
import {
  IdentifierSchema,
  INTERNAL_CALL_HEADER,
  internalCallBinding,
  defaultVisibility,
  isVisibilityAllowed,
  verifyInternalCall,
} from '@ia-foss/core';
import {
  fetchIaMetadata,
  planImport,
  IaItemNotFoundError,
  IaRateLimitedError,
  MAX_IMPORT_FILES,
  type FetchFn,
} from '../import/iaImport.js';
import type { ItemImportRunner } from '../import/itemImportJobs.js';
import { RESERVED_IDENTIFIERS } from './ias3.js';
import {
  IaAccountNotFoundError,
  cutShortSentence,
  listAccountUploads,
  parseAccountHandle,
} from '../import/iaAccount.js';
import { ACTIVE_ACCOUNT_STATUSES, settleAccountImport, sortUploads } from '../import/accountImports.js';

/**
 * Importing archive.org items on someone's behalf — called ONLY by this archive's own web app,
 * which has already checked who the person is and that they may import. Every request must carry
 * a short-lived signature made with the shared secret (core `internal-call`); without it the
 * answer is 404, as if nothing were here.
 *
 *   POST /internal/import-items/plan          { identifier, originalsOnly? }
 *   GET  /internal/import-items/jobs          ?userId=…&all=1
 *   POST /internal/import-items/jobs          { identifier, userId, staff, originalsOnly?, visibility? }
 *   POST /internal/import-items/jobs/:id/cancel { userId, staff }
 *   POST /internal/import-items/jobs/clear      { userId, staff }   forget ended imports
 *   POST /internal/import-items/accounts/clear  { userId, staff }
 *
 * Everything one archive.org account uploaded (see import/accountImports.ts):
 *   POST /internal/import-items/accounts/plan       { handle, userId, staff }   nothing is copied
 *   GET  /internal/import-items/accounts            ?userId=…&all=1
 *   POST /internal/import-items/accounts            { handle, userId, staff, originalsOnly?, visibility? }
 *   POST /internal/import-items/accounts/:id/check  { userId, staff }   look for new uploads
 *   POST /internal/import-items/accounts/:id/cancel { userId, staff }
 * `handle` is `@name` or the profile link. The items of an account import are item imports like
 * any other, but they are listed with their account, not among `jobs`.
 *
 * A job's `status` is queued | running | done | incomplete | failed | canceled. `incomplete` means
 * it ran to its end but some files could not be fetched: `filesFailed` says how many and `note`
 * lists them (see itemImportJobs.ts). Starting the same item again fetches only what is missing.
 *
 * `staff` says the web app found the person to be an owner or administrator: they may add to an
 * item someone else owns, see everyone's imports, and run several at once.
 */
const PURPOSE = 'import-items';

interface JobRow {
  id: string;
  identifier: string;
  requestedById: string;
  status: string;
  originalsOnly: boolean;
  visibility: string;
  filesTotal: number;
  filesDone: number;
  filesFailed: number;
  bytesTotal: bigint;
  bytesDone: bigint;
  activeFiles?: unknown;
  note: string | null;
  createdAt: Date;
  finishedAt: Date | null;
}

const shape = (j: JobRow) => ({
  id: j.id,
  identifier: j.identifier,
  requestedById: j.requestedById,
  status: j.status,
  originalsOnly: j.originalsOnly,
  visibility: j.visibility,
  filesTotal: j.filesTotal,
  filesDone: j.filesDone,
  filesFailed: j.filesFailed,
  bytesTotal: j.bytesTotal.toString(),
  bytesDone: j.bytesDone.toString(),
  // Only while it runs: what is downloading now (a finished import has nothing in progress).
  downloading: j.status === 'running' && Array.isArray(j.activeFiles) ? j.activeFiles.slice(0, 8) : [],
  note: j.note,
  created: j.createdAt.toISOString(),
  finished: j.finishedAt?.toISOString() ?? null,
});

export function registerImportItemRoutes(
  app: FastifyInstance,
  ctx: {
    prisma: PrismaClient;
    runner: ItemImportRunner;
    fetchImpl?: FetchFn;
    /** For tests: how the list of an account's uploads is asked for. */
    accountList?: { pageSize?: number; limit?: number; sleep?: (ms: number) => Promise<void> };
  },
): void {
  const { prisma, runner } = ctx;
  const fetchOpt = ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {};
  const listOpt = ctx.accountList ?? {};

  const trusted = (req: FastifyRequest, reply: FastifyReply): boolean => {
    const h = req.headers[INTERNAL_CALL_HEADER];
    // The signature covers this exact request: method, address (with its query) and body.
    const asked = internalCallBinding(req.method, req.url, req.method === 'GET' ? undefined : (req.body ?? {}));
    if (verifyInternalCall(Array.isArray(h) ? h[0] : h, PURPOSE, app.config.authSecret, Date.now(), asked)) {
      return true;
    }
    void reply.status(404).send({ error: 'Not found' });
    return false;
  };
  const fail = (reply: FastifyReply, status: number, error: string) => reply.status(status).send({ error });
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

  /** The name as archive.org spells it, or null when it cannot be an item here. */
  const cleanIdentifier = (v: unknown): string | null => {
    const id = text(v, 200);
    if (!IdentifierSchema.safeParse(id).success) return null;
    if (RESERVED_IDENTIFIERS.has(id.toLowerCase())) return null;
    return id;
  };

  app.post('/internal/import-items/plan', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const identifier = cleanIdentifier(body.identifier);
    if (!identifier) return fail(reply, 400, 'That is not the name of an archive.org item.');
    try {
      // Someone is waiting for this answer: do not sit out a long "slow down" from archive.org.
      const meta = await fetchIaMetadata(identifier, { ...fetchOpt, patienceMs: 20_000 });
      const plan = planImport(meta, { originalsOnly: body.originalsOnly === true });
      if (plan.files.length > MAX_IMPORT_FILES) {
        return fail(reply, 400, `That item has more files than can be imported at once (${MAX_IMPORT_FILES.toLocaleString('en-US')}).`);
      }
      const existing = await app.deps.repo.getItem(plan.mapped.identifier);
      return reply.send({
        identifier: plan.mapped.identifier,
        title: plan.mapped.metadata['title']?.[0] ?? plan.mapped.identifier,
        mediatype: plan.mapped.mediatype,
        files: plan.files.length,
        originals: plan.files.filter((f) => f.source === 'original').length,
        totalBytes: plan.totalBytes,
        existing: existing
          ? { ownerId: existing.createdById ?? null, darkened: existing.darkenedAt != null }
          : null,
      });
    } catch (err) {
      if (err instanceof IaItemNotFoundError) {
        return fail(reply, 404, 'archive.org has no public item with that name.');
      }
      if (err instanceof IaRateLimitedError) {
        return fail(reply, 409, 'archive.org is asking everyone to slow down right now. Please try again in a few minutes.');
      }
      req.log.warn(err, 'import plan failed');
      return fail(reply, 502, 'archive.org did not answer. Please try again in a moment.');
    }
  });

  app.get('/internal/import-items/jobs', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const q = req.query as { userId?: string; all?: string };
    const userId = text(q.userId, 64);
    if (!userId) return fail(reply, 400, 'Missing account.');
    const rows = await prisma.itemImportJob.findMany({
      where: { accountImportId: null, ...(q.all === '1' ? {} : { requestedById: userId }) },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
    return reply.send({ jobs: rows.map(shape) });
  });

  app.post('/internal/import-items/jobs', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const identifier = cleanIdentifier(body.identifier);
    const userId = text(body.userId, 64);
    const staff = body.staff === true;
    if (!identifier) return fail(reply, 400, 'That is not the name of an archive.org item.');
    if (!userId) return fail(reply, 400, 'Missing account.');
    const visibility = text(body.visibility, 16) || defaultVisibility();
    if (!isVisibilityAllowed(visibility)) {
      return fail(reply, 400, `This archive does not allow ${visibility} items. Choose another visibility.`);
    }
    const intoCollection = await chosenCollection(body, staff);
    if (intoCollection instanceof Error) return fail(reply, 400, intoCollection.message);
    const existing = await app.deps.repo.getItem(identifier);
    if (existing?.darkenedAt != null) {
      return fail(reply, 409, 'An item with that name was made unavailable here, so it cannot be imported.');
    }
    if (existing && existing.createdById !== userId && !staff) {
      return fail(reply, 409, 'An item with that name already exists here and belongs to someone else.');
    }
    // Look and add under one lock: two requests arriving together must not both get in.
    const made = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'item-import-admission'}, 0))`;
      const active = await tx.itemImportJob.findMany({
        where: { status: { in: ['queued', 'running'] } },
        select: { identifier: true, requestedById: true },
      });
      if (active.some((j) => j.identifier === identifier)) return 'That item is already being imported.';
      if (!staff && (await queueOf(tx, userId)) >= MAX_QUEUED) return QUEUE_FULL;
      return tx.itemImportJob.create({
        data: {
          identifier, requestedById: userId, asStaff: staff,
          originalsOnly: body.originalsOnly === true, visibility, intoCollection,
        },
      });
    });
    if (typeof made === 'string') return fail(reply, 409, made);
    runner.kick();
    return reply.status(201).send({ job: shape(made) });
  });

  /**
   * Forget imports that have ended: the person's own, or everyone's for staff. Only the record
   * goes; the items stay. Imports waiting or running are never touched, and neither are the
   * items of an account import (they are listed, and cleared, with their account).
   */
  app.post('/internal/import-items/jobs/clear', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const userId = text(body.userId, 64);
    if (!userId) return fail(reply, 400, 'userId is required');
    const gone = await prisma.itemImportJob.deleteMany({
      where: {
        accountImportId: null,
        status: { notIn: ['queued', 'running'] },
        ...(body.staff === true ? {} : { requestedById: userId }),
      },
    });
    return reply.send({ cleared: gone.count });
  });

  app.post('/internal/import-items/accounts/clear', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const userId = text(body.userId, 64);
    if (!userId) return fail(reply, 400, 'userId is required');
    // Under the admission lock: an account being checked again at this moment is not removed
    // from under the items it is about to queue.
    const cleared = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'item-import-admission'}, 0))`;
      const ended = await tx.accountImport.findMany({
        where: {
          status: { notIn: [...ACTIVE_ACCOUNT_STATUSES] },
          ...(body.staff === true ? {} : { requestedById: userId }),
        },
        select: { id: true },
      });
      const ids = ended.map((a) => a.id);
      if (ids.length === 0) return 0;
      await tx.itemImportJob.deleteMany({
        where: { accountImportId: { in: ids }, status: { notIn: ['queued', 'running'] } },
      });
      // (an account that has ended has no item waiting or running; should one be there all the
      // same, the account stays so that item is still shown somewhere)
      const busy = await tx.itemImportJob.findMany({
        where: { accountImportId: { in: ids } },
        select: { accountImportId: true },
      });
      const keep = new Set(busy.map((j) => j.accountImportId));
      const gone = await tx.accountImport.deleteMany({ where: { id: { in: ids.filter((id) => !keep.has(id)) } } });
      return gone.count;
    });
    return reply.send({ cleared });
  });

  app.post('/internal/import-items/jobs/:id/cancel', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as Record<string, unknown>;
    const userId = text(body.userId, 64);
    const job = await prisma.itemImportJob.findUnique({ where: { id } });
    if (!job || (job.requestedById !== userId && body.staff !== true)) {
      return fail(reply, 404, 'No such import.');
    }
    // Not started yet: it simply never runs. Running: it stops after the file it is on.
    const queued = await prisma.itemImportJob.updateMany({
      where: { id, status: 'queued' },
      data: { status: 'canceled', finishedAt: new Date(), note: 'Stopped before it started.' },
    });
    // Read it again: it may have started between the first look and the line above.
    let now = await prisma.itemImportJob.findUnique({ where: { id } });
    if (queued.count === 0 && now?.status === 'running') {
      // On the row at once, not only in this process's memory: a stop must hold even if the
      // service restarts before the download has wound down (a restart puts running jobs back).
      await prisma.itemImportJob.updateMany({
        where: { id, status: 'running' },
        data: { status: 'canceled', finishedAt: new Date(), note: 'Stopped. The files copied so far are kept.' },
      });
      runner.requestStop(id);
      now = await prisma.itemImportJob.findUnique({ where: { id } });
    }
    return reply.send({ job: now ? shape(now) : null });
  });

  // -------------------------------------------------------------------------------------------
  // Everything one archive.org account uploaded
  // -------------------------------------------------------------------------------------------

  interface AccountRow {
    id: string;
    handle: string;
    requestedById: string;
    status: string;
    originalsOnly: boolean;
    visibility: string;
    found: number;
    alreadyHere: number;
    imported: number;
    missing: number;
    cutShort: string | null;
    note: string | null;
    createdAt: Date;
    lastCheckedAt: Date | null;
    finishedAt: Date | null;
  }
  const accountShape = (a: AccountRow, current: JobRow | null = null) => ({
    id: a.id,
    handle: a.handle,
    requestedById: a.requestedById,
    status: a.status,
    originalsOnly: a.originalsOnly,
    visibility: a.visibility,
    found: a.found,
    alreadyHere: a.alreadyHere,
    imported: a.imported,
    missing: a.missing,
    waiting: a.status === 'importing' ? Math.max(0, a.found - a.alreadyHere - a.imported - a.missing) : 0,
    cutShort: a.cutShort != null,
    note: a.note,
    created: a.createdAt.toISOString(),
    lastChecked: a.lastCheckedAt?.toISOString() ?? null,
    finished: a.finishedAt?.toISOString() ?? null,
    current: current ? shape(current) : null,
  });
  const NO_ACCOUNT = 'Enter an archive.org account: its page link (archive.org/details/@name) or @name.';

  app.post('/internal/import-items/accounts/plan', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const handle = parseAccountHandle(body.handle);
    const userId = text(body.userId, 64);
    if (!handle) return fail(reply, 400, NO_ACCOUNT);
    if (!userId) return fail(reply, 400, 'Missing account.');
    try {
      // Someone is waiting for this answer: do not sit out a long "slow down" from archive.org.
      const listing = await listAccountUploads(handle, { ...fetchOpt, ...listOpt, patienceMs: 20_000 });
      const sorted = await sortUploads(
        prisma, listing.uploads, { userId, staff: body.staff === true }, RESERVED_IDENTIFIERS,
      );
      const sized = sorted.toImport.filter((u) => u.itemSize != null);
      return reply.send({
        handle,
        found: listing.uploads.length,
        alreadyHere: sorted.alreadyHere,
        toImport: sorted.toImport.length,
        cannot: sorted.cannot.length,
        collectionsLeftOut: listing.collectionsLeftOut,
        // what archive.org says those items weigh, copies it made included
        totalBytes: sized.reduce((sum, u) => sum + (u.itemSize ?? 0), 0),
        sizeKnownFor: sized.length,
        cutShort: cutShortSentence(listing) || null,
      });
    } catch (err) {
      if (err instanceof IaAccountNotFoundError) return fail(reply, 404, 'archive.org has no account with that name.');
      if (err instanceof IaRateLimitedError) {
        return fail(reply, 409, 'archive.org is asking everyone to slow down right now. Please try again in a few minutes.');
      }
      req.log.warn(err, 'account import plan failed');
      return fail(reply, 502, 'archive.org did not answer. Please try again in a moment.');
    }
  });

  app.get('/internal/import-items/accounts', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const q = req.query as { userId?: string; all?: string };
    const userId = text(q.userId, 64);
    if (!userId) return fail(reply, 400, 'Missing account.');
    const rows = await prisma.accountImport.findMany({
      where: q.all === '1' ? {} : { requestedById: userId },
      orderBy: { checkStartedAt: 'desc' },
      take: 30,
    });
    const importing = rows.filter((r) => r.status === 'importing').map((r) => r.id);
    const running = importing.length
      ? await prisma.itemImportJob.findMany({ where: { status: 'running', accountImportId: { in: importing } } })
      : [];
    return reply.send({
      accounts: rows.map((r) => accountShape(r, running.find((j) => j.accountImportId === r.id) ?? null)),
    });
  });

  /**
   * Imports wait their turn: one is copied at a time, the rest queue in the order they were asked
   * for. So that one person cannot fill the queue, each may have this many waiting or running
   * (an account counts once, however many items it has). The people running the archive are not
   * limited.
   */
  const MAX_QUEUED = 10;
  const QUEUE_FULL = `You already have ${MAX_QUEUED} imports waiting. Wait for one to finish, or stop one.`;
  const queueOf = async (tx: Pick<typeof prisma, 'itemImportJob' | 'accountImport'>, userId: string): Promise<number> =>
    (await tx.itemImportJob.count({
      where: { requestedById: userId, accountImportId: null, status: { in: ['queued', 'running'] } },
    })) +
    (await tx.accountImport.count({ where: { requestedById: userId, status: { in: [...ACTIVE_ACCOUNT_STATUSES] } } }));

  /**
   * The collections an import should put its items into (`collections`: names; `collection`: one
   * name). Only the people running the archive may choose here (they may add to any collection);
   * each must be a collection that exists. Stored as one comma-separated value: a name cannot
   * contain a comma.
   */
  const chosenCollection = async (body: Record<string, unknown>, staff: boolean): Promise<string | null | Error> => {
    const raw = Array.isArray(body.collections) ? body.collections : [body.collection];
    const names = [...new Set(raw.map((v) => text(v, 100)).filter((v): v is string => !!v))];
    if (names.length === 0) return null;
    if (!staff) return new Error('Only administrators can choose collections for an import.');
    if (names.length > 20) return new Error('Choose at most 20 collections.');
    for (const name of names) {
      const target = name.includes(',') ? null : await app.deps.repo.getItem(name);
      if (!target || target.mediatype !== 'collection' || target.darkenedAt != null) {
        return new Error(`There is no collection named "${name}" here.`);
      }
    }
    return names.join(',');
  };

  /** Queue a check of `handle` for this person — a first import, or a look for new uploads. */
  const queueCheck = async (
    who: { userId: string; staff: boolean },
    what: { handle: string; originalsOnly: boolean; visibility: string; intoCollection: string | null } | { id: string },
  ) =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'item-import-admission'}, 0))`;
      const existing =
        'id' in what
          ? await tx.accountImport.findUnique({ where: { id: what.id } })
          : await tx.accountImport.findUnique({
              where: { requestedById_handleKey: { requestedById: who.userId, handleKey: what.handle.toLowerCase() } },
            });
      if ('id' in what && (!existing || (existing.requestedById !== who.userId && !who.staff))) return null;
      const handleKey = existing?.handleKey ?? ('handle' in what ? what.handle.toLowerCase() : '');
      const active = await tx.accountImport.findMany({
        where: { status: { in: [...ACTIVE_ACCOUNT_STATUSES] } },
        select: { handleKey: true, requestedById: true },
      });
      if (active.some((a) => a.handleKey === handleKey)) return 'That account is already being imported.';
      // A new one joins the queue; asking again for one already in the list is not a new place.
      if (!who.staff && !existing && (await queueOf(tx, who.userId)) >= MAX_QUEUED) return QUEUE_FULL;
      // This check's item imports are the ones created from now on (see settleAccountImport).
      const fresh = {
        status: 'queued', found: 0, listed: 0, alreadyHere: 0, imported: 0, missing: 0, cutShort: null,
        stoppedWhy: null, note: null, finishedAt: null,
      };
      if (!existing) {
        if (!('handle' in what)) return null;
        return tx.accountImport.create({
          data: {
            handle: what.handle, handleKey, requestedById: who.userId, asStaff: who.staff,
            originalsOnly: what.originalsOnly, visibility: what.visibility, intoCollection: what.intoCollection,
          },
        });
      }
      const last = await tx.itemImportJob.findFirst({
        where: { accountImportId: existing.id },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      const now = Date.now();
      return tx.accountImport.update({
        where: { id: existing.id },
        data: {
          ...fresh,
          checkStartedAt: new Date(Math.max(now, (last?.createdAt.getTime() ?? 0) + 1)),
          // staff rights are those of whoever asks now, and only for the person whose import it is
          ...(existing.requestedById === who.userId ? { asStaff: who.staff } : {}),
          ...('handle' in what ? { originalsOnly: what.originalsOnly, visibility: what.visibility, intoCollection: what.intoCollection } : {}),
        },
      });
    });

  app.post('/internal/import-items/accounts', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const handle = parseAccountHandle(body.handle);
    const userId = text(body.userId, 64);
    if (!handle) return fail(reply, 400, NO_ACCOUNT);
    if (!userId) return fail(reply, 400, 'Missing account.');
    const visibility = text(body.visibility, 16) || defaultVisibility();
    if (!isVisibilityAllowed(visibility)) {
      return fail(reply, 400, `This archive does not allow ${visibility} items. Choose another visibility.`);
    }
    const intoCollection = await chosenCollection(body, body.staff === true);
    if (intoCollection instanceof Error) return fail(reply, 400, intoCollection.message);
    const made = await queueCheck(
      { userId, staff: body.staff === true },
      { handle, originalsOnly: body.originalsOnly === true, visibility, intoCollection },
    );
    if (made === null) return fail(reply, 404, 'No such import.');
    if (typeof made === 'string') return fail(reply, 409, made);
    runner.kick();
    return reply.status(201).send({ account: accountShape(made) });
  });

  app.post('/internal/import-items/accounts/:id/check', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as Record<string, unknown>;
    const userId = text(body.userId, 64);
    if (!userId) return fail(reply, 400, 'Missing account.');
    const made = await queueCheck({ userId, staff: body.staff === true }, { id });
    if (made === null) return fail(reply, 404, 'No such import.');
    if (typeof made === 'string') return fail(reply, 409, made);
    if (!isVisibilityAllowed(made.visibility)) {
      // the archive's rules changed since: nothing was queued under the old one
      await prisma.accountImport.update({
        where: { id: made.id },
        data: { status: 'failed', finishedAt: new Date(), note: `This archive no longer allows ${made.visibility} items. Start the import again and choose another visibility.` },
      });
      return fail(reply, 409, `This archive no longer allows ${made.visibility} items. Start the import again and choose another visibility.`);
    }
    runner.kick();
    return reply.send({ account: accountShape(made) });
  });

  app.post('/internal/import-items/accounts/:id/cancel', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as Record<string, unknown>;
    const userId = text(body.userId, 64);
    const row = await prisma.accountImport.findUnique({ where: { id } });
    if (!row || (row.requestedById !== userId && body.staff !== true)) return fail(reply, 404, 'No such import.');
    // Under the admission lock, so a list that is just arriving cannot queue items after this.
    const was = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'item-import-admission'}, 0))`;
      const now = await tx.accountImport.findUnique({ where: { id } });
      if (!now || !(ACTIVE_ACCOUNT_STATUSES as readonly string[]).includes(now.status)) return null;
      await tx.accountImport.update({
        where: { id },
        data: { status: 'canceled', finishedAt: new Date(), note: 'Stopped. The items copied so far are kept.' },
      });
      await tx.itemImportJob.updateMany({
        where: { accountImportId: id, status: 'queued' },
        data: { status: 'canceled', finishedAt: new Date(), note: 'Stopped before it started.' },
      });
      // The item being copied right now: stopped on its row too, in the same step, so the stop
      // holds across a restart (which puts running jobs back in the queue).
      const running = await tx.itemImportJob.findMany({ where: { accountImportId: id, status: 'running' }, select: { id: true } });
      await tx.itemImportJob.updateMany({
        where: { accountImportId: id, status: 'running' },
        data: { status: 'canceled', finishedAt: new Date(), note: 'Stopped. The files copied so far are kept.' },
      });
      return { status: now.status, running: running.map((j) => j.id) };
    });
    if (was?.status === 'listing') runner.requestStop(id);
    if (was?.status === 'importing') {
      for (const j of was.running) runner.requestStop(j);
      await settleAccountImport(prisma, id);
    }
    const after = await prisma.accountImport.findUnique({ where: { id } });
    return reply.send({ account: after ? accountShape(after) : null });
  });
}
