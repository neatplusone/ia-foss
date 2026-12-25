import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@ia-foss/db';
import { IdentifierSchema, INTERNAL_CALL_HEADER, internalCallBinding, verifyInternalCall } from '@ia-foss/core';
import { changeCollection, MAX_BULK_ITEMS, transferItems } from '../repo/itemAdmin.js';
import { deleteItems, reclaimBlobs } from '../repo/itemDelete.js';
import { MAX_RENAMES, renameFiles } from '../repo/itemFiles.js';
import { enqueueDerive, type DeriveQueue } from '../derive/queue.js';

/**
 * Things the people running the archive do to many items at once — called ONLY by this archive's
 * own web app, which has already checked who is signed in. Every request carries a short-lived
 * signature made with the shared secret (core `internal-call`); without it the answer is 404.
 * The role of the person acting (`actorId`) is read again here, from the database.
 *
 *   POST /internal/admin-items/transfer
 *        { actorId, toUserId, items: [{ identifier, ownerId|null }] }
 *        200 { moved, bytes, to: { id, name, email } }
 *        4xx { error, refused: [{ identifier, reason }] }        — nothing was moved
 *
 *   POST /internal/admin-items/collection
 *        { actorId, collection, action: 'add'|'remove', identifiers: [...] }
 *        200 { changed, unchanged, refused: [{ identifier, reason }], collection: { identifier, title } }
 *        4xx { error }
 *
 *   POST /internal/admin-items/delete
 *        { actorId, identifiers: [...] }
 *        200 { deleted, bytes }
 *        4xx { error, refused: [{ identifier, reason }] }        — nothing was deleted
 *        For good: the uploader's own items, or anyone's for owners and administrators.
 *
 *   POST /internal/admin-items/rename-files
 *        { actorId, identifier, moves: [{ from, to }] }
 *        200 { renamed: [{ from, to }] }      — includes the derived files that went along
 *        4xx { error }                         — nothing was renamed
 *        The uploader's own item, or anyone's for staff. A folder is part of the name.
 *
 * A move is all or nothing (see repo/itemAdmin.ts); a collection change is item by item.
 */
const PURPOSE = 'admin-items';

export function registerAdminItemRoutes(
  app: FastifyInstance,
  ctx: { prisma: PrismaClient; blobStore: { delete(sha256: string): Promise<void> }; deriveQueue?: DeriveQueue },
): void {
  const { prisma } = ctx;

  const trusted = (req: FastifyRequest, reply: FastifyReply): boolean => {
    const h = req.headers[INTERNAL_CALL_HEADER];
    const asked = internalCallBinding(req.method, req.url, req.body ?? {});
    if (verifyInternalCall(Array.isArray(h) ? h[0] : h, PURPOSE, app.config.authSecret, Date.now(), asked)) {
      return true;
    }
    void reply.status(404).send({ error: 'Not found' });
    return false;
  };
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const identifierOf = (v: unknown): string | null => {
    const id = text(v, 200);
    return IdentifierSchema.safeParse(id).success ? id : null;
  };

  app.post('/internal/admin-items/transfer', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const actorId = text(body.actorId, 64);
    const toUserId = text(body.toUserId, 64);
    const raw = Array.isArray(body.items) ? body.items : [];
    if (!actorId || !toUserId) return reply.status(400).send({ error: 'Choose an account.', refused: [] });
    if (raw.length > MAX_BULK_ITEMS) {
      return reply.status(400).send({ error: `Choose at most ${MAX_BULK_ITEMS} items at a time.`, refused: [] });
    }
    const items: Array<{ identifier: string; ownerId: string | null }> = [];
    for (const r of raw) {
      const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
      const identifier = identifierOf(o.identifier);
      if (!identifier) return reply.status(400).send({ error: 'One of the chosen items has no valid name.', refused: [] });
      items.push({ identifier, ownerId: text(o.ownerId, 64) || null });
    }
    const result = await transferItems(prisma, {
      actorId, toUserId, items, cap: app.config.quotas.maxStorageBytesPerUser,
    });
    if (!result.ok) return reply.status(result.status).send({ error: result.error, refused: result.refused });
    return reply.send({ moved: result.moved, bytes: result.bytes.toString(), to: result.to });
  });

  app.post('/internal/admin-items/delete', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const actorId = text(body.actorId, 64);
    const raw = Array.isArray(body.identifiers) ? body.identifiers : [];
    if (!actorId) return reply.status(400).send({ error: 'Something was missing from the request.', refused: [] });
    if (raw.length > MAX_BULK_ITEMS) {
      return reply.status(400).send({ error: `Choose at most ${MAX_BULK_ITEMS} items at a time.`, refused: [] });
    }
    const identifiers: string[] = [];
    for (const r of raw) {
      const identifier = identifierOf(r);
      if (!identifier) return reply.status(400).send({ error: 'One of the chosen items has no valid name.', refused: [] });
      identifiers.push(identifier);
    }
    const result = await deleteItems(prisma, { actorId, identifiers });
    if (!result.ok) return reply.status(result.status).send({ error: result.error, refused: result.refused });
    // The items are gone. Their bytes follow after the answer: for an item of many files that
    // takes minutes, and the person waiting would be told it failed when it had not. A failure
    // here is logged and never undoes the delete.
    const log = req.log;
    const started = Date.now();
    void reclaimBlobs(prisma, ctx.blobStore, result.contents, (err, sha256) =>
      log.warn({ err, sha256 }, 'stored content of a deleted item could not be removed'),
    ).then(
      (removed) => log.info({ event: 'item_delete_reclaim', looked: result.contents.length, removed, ms: Date.now() - started },
        'stored contents of deleted items removed'),
      (err) => log.error({ err }, 'removing the stored contents of deleted items stopped'),
    );
    return reply.send({ deleted: result.deleted, bytes: result.bytes.toString() });
  });

  app.post('/internal/admin-items/rename-files', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const actorId = text(body.actorId, 64);
    const identifier = identifierOf(body.identifier);
    const raw = Array.isArray(body.moves) ? body.moves : [];
    if (!actorId || !identifier) return reply.status(400).send({ error: 'Something was missing from the request.' });
    if (raw.length > MAX_RENAMES) return reply.status(400).send({ error: `At most ${MAX_RENAMES} files can be renamed at a time.` });
    const moves: Array<{ from: string; to: string }> = [];
    for (const r of raw) {
      const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
      // Names are taken exactly as given: a space at either end is part of a name that exists.
      if (typeof o.from !== 'string' || typeof o.to !== 'string' || o.from.length > 1024 || o.to.length > 1024) {
        return reply.status(400).send({ error: 'One of the files has no valid name.' });
      }
      moves.push({ from: o.from, to: o.to });
    }
    const result = await renameFiles(prisma, { actorId, identifier, moves });
    if (!result.ok) return reply.status(result.status).send({ error: result.error });
    // Thumbnails, text and the like that were still waiting were queued under the old name. Queue
    // them again; what already exists (and went along with the rename) is not made twice.
    for (const o of result.originals) {
      await enqueueDerive(ctx.deriveQueue, { identifier, filename: o.filename, sha256: o.sha256 }, app.log as never);
    }
    return reply.send({ renamed: result.renamed });
  });

  app.post('/internal/admin-items/collection', async (req, reply) => {
    if (!trusted(req, reply)) return reply;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const actorId = text(body.actorId, 64);
    const collection = identifierOf(body.collection);
    const action = body.action === 'remove' ? 'remove' : body.action === 'add' ? 'add' : null;
    const raw = Array.isArray(body.identifiers) ? body.identifiers : [];
    if (!actorId || !action) return reply.status(400).send({ error: 'Something was missing from the request.' });
    if (!collection) return reply.status(400).send({ error: 'Choose a collection.' });
    if (raw.length > MAX_BULK_ITEMS) {
      return reply.status(400).send({ error: `Choose at most ${MAX_BULK_ITEMS} items at a time.` });
    }
    const identifiers: string[] = [];
    for (const r of raw) {
      const identifier = identifierOf(r);
      if (!identifier) return reply.status(400).send({ error: 'One of the chosen items has no valid name.' });
      identifiers.push(identifier);
    }
    const result = await changeCollection(prisma, { actorId, collection, action, identifiers });
    if (!result.ok) return reply.status(result.status).send({ error: result.error });
    return reply.send({
      changed: result.changed, unchanged: result.unchanged, refused: result.refused, collection: result.collection,
    });
  });
}
