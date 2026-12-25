import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@ia-foss/db';
import { INTERNAL_CALL_HEADER, internalCallBinding, loadConfig, signInternalCall } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../server.js';
import { deleteItems, reclaimBlobs, RECLAIM_LANES } from '../repo/itemDelete.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';
import { PrismaItemRepository } from '../repo/prisma.js';
import { QuotaExceededError } from '../repo/types.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { ItemImportRunner } from '../import/itemImportJobs.js';

/**
 * Moving items to another account and putting items into collections, against the TEST database
 * (real row locks). Gated on ITEMS_TEST_DATABASE_URL like the other `*.db.test.ts` suites.
 */
const TEST_DB_URL = process.env.ITEMS_TEST_DATABASE_URL;
if (TEST_DB_URL) {
  const name = new URL(TEST_DB_URL).pathname.replace(/^\//, '').replace(/\?.*$/, '');
  if (!name.endsWith('_test')) throw new Error(`Refusing to run destructive DB tests against "${name}".`);
}
const describeDb = TEST_DB_URL ? describe : describe.skip;

const SECRET = 'k'.repeat(40);
const env = {
  IA_BASE_URL: 'https://archive.example.org',
  IA_REPLAY_BASE_URL: 'https://replay.example.net',
  IA_DOWNLOAD_BASE_URL: 'https://dl.example.com',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/ia',
  REDIS_URL: 'redis://localhost:6379',
  IA_AUTH_SECRET: SECRET,
  S3_BUCKET: 'ia',
  S3_ACCESS_KEY_ID: 'key',
  S3_SECRET_ACCESS_KEY: 'secret',
};

describeDb('moving items between accounts and into collections', () => {
  let prisma: PrismaClient;
  let repo: PrismaItemRepository;
  let app: FastifyInstance;
  let admin: string;
  let alice: string;
  let bob: string;
  const roots: string[] = [];
  let store: LocalFsBlobStore;
  let n = 0;

  const call = (url: string, body: unknown, signed = true) =>
    app.inject({
      method: 'POST',
      url,
      headers: {
        ...(signed
          ? { [INTERNAL_CALL_HEADER]: signInternalCall('admin-items', SECRET, Date.now(), internalCallBinding('POST', url, body)) }
          : {}),
        'content-type': 'application/json',
      },
      payload: JSON.stringify(body),
    });
  const transfer = (body: Record<string, unknown>) => call('/internal/admin-items/transfer', body);
  const collection = (body: Record<string, unknown>) => call('/internal/admin-items/collection', body);

  async function start(cap = 0) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-adminitems-'));
    roots.push(dir);
    const blobStore = new LocalFsBlobStore(dir);
    store = blobStore;
    const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
    const runner = new ItemImportRunner({
      prisma, repo, blobStore, maxUploadBytes: 0, maxStorageBytesPerUser: cap, log: silent,
    });
    runner.kick = () => undefined;
    app = buildServer(loadConfig({ ...env, ...(cap ? { IA_QUOTA_STORAGE_BYTES: String(cap) } : {}) }), {
      blobStore, repo, keypairVerifier: new InMemoryKeypairVerifier(), importJobs: { prisma, runner },
    });
  }

  /** A sealed file of `size` bytes in `identifier`, charged the way an upload charges it. */
  async function put(identifier: string, filename: string, size: number, quota?: { userId: string; cap: number; reservedCharge: bigint }) {
    n += 1;
    const d = n.toString(16).padStart(8, '0');
    return repo.putFileRevision({
      identifier, filename, sha256: d.repeat(8), md5: d.repeat(4), sha1: d.repeat(5), size: BigInt(size),
      ...(quota ? { quota } : {}),
    });
  }
  async function makeItem(identifier: string, owner: string | null, size = 0, extra: { mediatype?: string; collection?: string[] } = {}) {
    await repo.ensureItem({
      identifier,
      createIfAbsent: true,
      ...(owner ? { createdById: owner } : {}),
      metadata: {
        title: [`Title of ${identifier}`],
        mediatype: [extra.mediatype ?? 'texts'],
        ...(extra.collection ? { collection: extra.collection } : {}),
      },
    });
    if (size > 0) await put(identifier, 'a.bin', size, owner ? { userId: owner, cap: 1_000_000_000, reservedCharge: 0n } : undefined);
  }
  const ownerOf = async (identifier: string) => (await prisma.item.findUnique({ where: { identifier } }))?.createdById ?? null;
  const quotaOf = async (userId: string) => {
    const q = await prisma.quota.findUnique({ where: { userId } });
    return { stored: Number(q?.storageBytes ?? 0n), reserved: Number(q?.reservedBytes ?? 0n) };
  };
  const sumOf = async (userId: string) =>
    Number((await prisma.item.aggregate({ where: { createdById: userId }, _sum: { itemSize: true } }))._sum.itemSize ?? 0n);
  const collectionsOf = async (identifier: string) =>
    (await prisma.metadataField.findMany({ where: { item: { identifier }, key: 'collection' }, orderBy: { idx: 'asc' } })).map((r) => r.value);

  beforeAll(async () => {
    const url = new URL(TEST_DB_URL!);
    if (!url.searchParams.has('connection_limit')) url.searchParams.set('connection_limit', '20');
    prisma = new PrismaClient({ datasources: { db: { url: url.toString() } } });
    await prisma.$connect();
    repo = new PrismaItemRepository(prisma);
  });
  afterAll(async () => {
    await prisma.$disconnect();
    for (const r of roots) await fs.rm(r, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE items.item, items.item_file, items.file_revision, items.metadata_field, items.derive_task, ' +
        'items.takedown, items.quota, items.audit_log, items.item_import_job, items.item_push_job, items.favorite, auth."user" RESTART IDENTITY CASCADE;',
    );
    const user = (name: string, role: 'owner' | 'admin' | 'moderator' | 'uploader' | 'viewer', emailVerified = true) =>
      prisma.user.create({ data: { name, email: `${name}@x.test`, role, emailVerified } }).then((u) => u.id);
    admin = await user('admin', 'admin');
    alice = await user('alice', 'uploader');
    bob = await user('bob', 'uploader');
    await start();
  });

  it('answers nothing without the web app\'s signature', async () => {
    await makeItem('book-one', alice, 100);
    const body = { actorId: admin, toUserId: bob, items: [{ identifier: 'book-one', ownerId: alice }] };
    expect((await call('/internal/admin-items/transfer', body, false)).statusCode).toBe(404);
    expect((await call('/internal/admin-items/collection', { actorId: admin }, false)).statusCode).toBe(404);
    const other = await app.inject({
      method: 'POST',
      url: '/internal/admin-items/transfer',
      headers: {
        [INTERNAL_CALL_HEADER]: signInternalCall('import-items', SECRET, Date.now(), internalCallBinding('POST', '/internal/admin-items/transfer', body)),
        'content-type': 'application/json',
      },
      payload: JSON.stringify(body),
    });
    expect(other.statusCode).toBe(404); // a signature made for another purpose
    expect(await ownerOf('book-one')).toBe(alice);
  });

  it('moves items to the other account, with the storage counted against each', async () => {
    await makeItem('book-one', alice, 100);
    await makeItem('book-two', alice, 250);
    await makeItem('book-three', alice, 40);
    await makeItem('bobs-own', bob, 7);
    expect(await quotaOf(alice)).toEqual({ stored: 390, reserved: 0 });
    // an import and a send that are over keep who asked for them
    await prisma.$executeRawUnsafe(
      `INSERT INTO items.item_import_job (id, identifier, "requestedById", status) VALUES ('${randomUUID()}', 'book-one', '${alice}', 'done')`,
    );

    const res = await transfer({
      actorId: admin, toUserId: bob,
      items: [{ identifier: 'book-one', ownerId: alice }, { identifier: 'book-two', ownerId: alice }],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ moved: 2, bytes: '350', to: { id: bob, email: 'bob@x.test' } });
    expect(await ownerOf('book-one')).toBe(bob);
    expect(await ownerOf('book-two')).toBe(bob);
    expect(await ownerOf('book-three')).toBe(alice);
    expect(await quotaOf(alice)).toEqual({ stored: 40, reserved: 0 });
    expect(await quotaOf(bob)).toEqual({ stored: 357, reserved: 0 });
    const jobs = await prisma.$queryRawUnsafe<{ requestedById: string }[]>('SELECT "requestedById" FROM items.item_import_job');
    expect(jobs.map((j) => j.requestedById)).toEqual([alice]);

    const audit = await prisma.auditLog.findMany({ where: { action: 'item.transfer' }, orderBy: { target: 'asc' } });
    expect(audit.map((a) => [a.actor, a.target])).toEqual([[admin, 'book-one'], [admin, 'book-two']]);
    expect(audit[0]!.detail).toMatchObject({ from: alice, fromEmail: 'alice@x.test', to: bob, toEmail: 'bob@x.test', by: 'admin@x.test', bytes: '100' });

    // moving back is the way to undo
    const back = await transfer({ actorId: admin, toUserId: alice, items: [{ identifier: 'book-one', ownerId: bob }] });
    expect(back.statusCode).toBe(200);
    expect(await quotaOf(alice)).toEqual({ stored: 140, reserved: 0 });
    expect(await quotaOf(bob)).toEqual({ stored: 257, reserved: 0 });
  });

  it('gives an item that has no account to one', async () => {
    await makeItem('orphan-one', null, 60);
    const res = await transfer({ actorId: admin, toUserId: bob, items: [{ identifier: 'orphan-one', ownerId: null }] });
    expect(res.statusCode).toBe(200);
    expect(await ownerOf('orphan-one')).toBe(bob);
    expect(await quotaOf(bob)).toEqual({ stored: 60, reserved: 0 });
  });

  it('refuses when the other account would go over its limit, and changes nothing', async () => {
    await start(1000);
    await makeItem('book-one', alice, 300);
    await makeItem('book-two', alice, 300);
    await makeItem('bobs-own', bob, 500);
    const items = [{ identifier: 'book-one', ownerId: alice }, { identifier: 'book-two', ownerId: alice }];
    const res = await transfer({ actorId: admin, toUserId: bob, items });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/Nothing was moved.*bob@x\.test.*not have enough room/);
    expect(await ownerOf('book-one')).toBe(alice);
    expect(await ownerOf('book-two')).toBe(alice);
    expect(await quotaOf(alice)).toEqual({ stored: 600, reserved: 0 });
    expect(await quotaOf(bob)).toEqual({ stored: 500, reserved: 0 });
    expect(await prisma.auditLog.count({ where: { action: 'item.transfer' } })).toBe(0);

    // one of them fits (500 + 300 <= 1000) …
    expect((await transfer({ actorId: admin, toUserId: bob, items: [items[0]] })).statusCode).toBe(200);
    expect(await quotaOf(bob)).toEqual({ stored: 800, reserved: 0 });
  });

  it('counts the uploads the other account has under way against its limit', async () => {
    await start(1000);
    await makeItem('book-one', alice, 300);
    await makeItem('bobs-own', bob, 500);
    const held = await repo.reserveStorage({ userId: bob, cap: 1000, maxUploadBytes: 0, currentRevisionSize: 0n, declaredSize: 300n });
    expect(held.ok).toBe(true);
    const res = await transfer({ actorId: admin, toUserId: bob, items: [{ identifier: 'book-one', ownerId: alice }] });
    expect(res.statusCode).toBe(409); // 500 + 300 reserved + 300 > 1000
    expect(await ownerOf('book-one')).toBe(alice);
    expect(await quotaOf(bob)).toEqual({ stored: 500, reserved: 300 });
  });

  it('refuses a selection that is out of date', async () => {
    await makeItem('book-one', alice, 100);
    await makeItem('book-two', alice, 100);
    const carol = (await prisma.user.create({ data: { name: 'carol', email: 'carol@x.test', role: 'uploader', emailVerified: true } })).id;
    await transfer({ actorId: admin, toUserId: carol, items: [{ identifier: 'book-two', ownerId: alice }] });
    const res = await transfer({
      actorId: admin, toUserId: bob,
      items: [{ identifier: 'book-one', ownerId: alice }, { identifier: 'book-two', ownerId: alice }, { identifier: 'not-there', ownerId: alice }],
    });
    expect(res.statusCode).toBe(409);
    const refused = res.json().refused as Array<{ identifier: string; reason: string }>;
    expect(refused.map((r) => r.identifier).sort()).toEqual(['book-two', 'not-there']);
    expect(refused.find((r) => r.identifier === 'book-two')!.reason).toMatch(/changed hands/);
    expect(await ownerOf('book-one')).toBe(alice); // all or nothing
    expect(await ownerOf('book-two')).toBe(carol);
    // and an item that is already there
    const same = await transfer({ actorId: admin, toUserId: alice, items: [{ identifier: 'book-one', ownerId: alice }] });
    expect(same.statusCode).toBe(409);
    expect(same.json().error).toMatch(/already belongs to alice@x\.test/);
  });

  it('refuses an item a moderator made unavailable', async () => {
    await makeItem('book-one', alice, 100);
    await prisma.item.update({ where: { identifier: 'book-one' }, data: { darkenedAt: new Date() } });
    const res = await transfer({ actorId: admin, toUserId: bob, items: [{ identifier: 'book-one', ownerId: alice }] });
    expect(res.statusCode).toBe(409);
    expect(res.json().refused[0].reason).toMatch(/moderator made this item unavailable/);
    expect(await ownerOf('book-one')).toBe(alice);
  });

  it('refuses an item that is being imported or sent to archive.org', async () => {
    await makeItem('book-one', alice, 100);
    await makeItem('book-two', alice, 100);
    for (const status of ['queued', 'running']) {
      await prisma.$executeRawUnsafe('TRUNCATE items.item_import_job');
      await prisma.$executeRawUnsafe(
        `INSERT INTO items.item_import_job (id, identifier, "requestedById", status) VALUES ('${randomUUID()}', 'book-one', '${alice}', '${status}')`,
      );
      const res = await transfer({ actorId: admin, toUserId: bob, items: [{ identifier: 'book-one', ownerId: alice }] });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(/being imported right now/);
    }
    await prisma.$executeRawUnsafe(
      `INSERT INTO items.item_push_job (id, identifier, "requestedById", status) VALUES ('${randomUUID()}', 'book-two', '${alice}', 'running')`,
    );
    const res = await transfer({ actorId: admin, toUserId: bob, items: [{ identifier: 'book-two', ownerId: alice }] });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/being sent to archive\.org right now/);
    expect(await ownerOf('book-one')).toBe(alice);
    expect(await ownerOf('book-two')).toBe(alice);
  });

  it('moves a collection like any other item', async () => {
    await makeItem('alices-shelf', alice, 0, { mediatype: 'collection' });
    const res = await transfer({ actorId: admin, toUserId: bob, items: [{ identifier: 'alices-shelf', ownerId: alice }] });
    expect(res.statusCode).toBe(200);
    expect(await ownerOf('alices-shelf')).toBe(bob);
  });

  it('never gives a community collection that belongs to nobody to an account', async () => {
    await makeItem('opensource_media', null, 0, { mediatype: 'collection' });
    const res = await transfer({ actorId: admin, toUserId: bob, items: [{ identifier: 'opensource_media', ownerId: null }] });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/community collections/);
    expect(await ownerOf('opensource_media')).toBe(null);
  });

  describe('deleting items for good', () => {
    const del = (body: Record<string, unknown>) => call('/internal/admin-items/delete', body);
    const exists = async (identifier: string) => (await prisma.item.count({ where: { identifier } })) === 1;

    it('removes the uploader’s own item with everything attached, and frees the space', async () => {
      await makeItem('book-one', alice, 100);
      await makeItem('book-two', alice, 250);
      const one = (await prisma.item.findUnique({ where: { identifier: 'book-one' } }))!;
      await prisma.favorite.create({ data: { userId: bob, itemId: one.id } });
      await prisma.$executeRawUnsafe(
        `INSERT INTO items.item_import_job (id, identifier, "requestedById", status) VALUES ('${randomUUID()}', 'book-one', '${alice}', 'done')`,
      );
      expect(await quotaOf(alice)).toEqual({ stored: 350, reserved: 0 });

      const res = await del({ actorId: alice, identifiers: ['book-one'] });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ deleted: 1, bytes: '100' });
      expect(await exists('book-one')).toBe(false);
      expect(await exists('book-two')).toBe(true);
      expect(await prisma.itemFile.count({ where: { itemId: one.id } })).toBe(0);
      expect(await prisma.fileRevision.count({ where: { itemId: one.id } })).toBe(0);
      expect(await prisma.favorite.count()).toBe(0);
      // the record of the import stays
      expect(await prisma.itemImportJob.count({ where: { identifier: 'book-one' } })).toBe(1);
      expect(await quotaOf(alice)).toEqual({ stored: 250, reserved: 0 });

      const audit = await prisma.auditLog.findMany({ where: { action: 'item.delete' } });
      expect(audit.map((a) => [a.actor, a.target])).toEqual([[alice, 'book-one']]);
      expect(audit[0]!.detail).toMatchObject({ title: 'Title of book-one', bytes: '100', files: 1, uploader: alice, own: true });

      // the name is held for a while (links to the deleted item's files may still be about), then free
      await expect(makeItem('book-one', bob, 5)).rejects.toThrow(/deleted a short while ago/);
      await prisma.auditLog.updateMany({ where: { action: 'item.delete' }, data: { createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000) } });
      await makeItem('book-one', bob, 5);
      expect(await ownerOf('book-one')).toBe(bob);
    });

    it('lets nobody delete someone else’s item except owners and administrators', async () => {
      await makeItem('book-one', alice, 100);
      const mod = (await prisma.user.create({ data: { name: 'mod', email: 'mod@x.test', role: 'moderator', emailVerified: true } })).id;
      for (const actorId of [bob, mod]) {
        const res = await del({ actorId, identifiers: ['book-one'] });
        expect(res.statusCode).toBe(404);
        // the same words as for an item that is not there at all
        expect(res.json().error).toBe((await del({ actorId, identifiers: ['no-such-item'] })).json().error);
      }
      expect((await del({ actorId: 'nobody', identifiers: ['book-one'] })).statusCode).toBe(403);
      expect(await exists('book-one')).toBe(true);

      const res = await del({ actorId: admin, identifiers: ['book-one'] });
      expect(res.statusCode).toBe(200);
      expect(await exists('book-one')).toBe(false);
      expect(await quotaOf(alice)).toEqual({ stored: 0, reserved: 0 });
      const audit = await prisma.auditLog.findFirst({ where: { action: 'item.delete' } });
      expect(audit).toMatchObject({ actor: admin, target: 'book-one' });
      expect(audit!.detail).toMatchObject({ uploaderEmail: 'alice@x.test', by: 'admin@x.test', own: false });
    });

    it('is all or nothing: one item that cannot go keeps the others', async () => {
      await makeItem('book-one', alice, 100);
      await makeItem('bobs-own', bob, 7);
      const res = await del({ actorId: alice, identifiers: ['book-one', 'bobs-own'] });
      expect(res.statusCode).toBe(409);
      expect(res.json().refused).toEqual([{ identifier: 'bobs-own', reason: 'This is not one of your uploads.' }]);
      expect(await exists('book-one')).toBe(true);
      expect(await prisma.auditLog.count({ where: { action: 'item.delete' } })).toBe(0);
    });

    it('keeps an item a moderator made unavailable, even from an administrator', async () => {
      await makeItem('book-one', alice, 100);
      await prisma.item.update({ where: { identifier: 'book-one' }, data: { darkenedAt: new Date() } });
      for (const actorId of [alice, admin]) {
        const res = await del({ actorId, identifiers: ['book-one'] });
        expect(res.statusCode).toBe(409);
        expect(res.json().error).toMatch(/made this item unavailable/);
      }
      expect(await exists('book-one')).toBe(true);
    });

    it('keeps a reported item from its uploader while the report is open', async () => {
      await makeItem('book-one', alice, 100);
      const one = (await prisma.item.findUnique({ where: { identifier: 'book-one' } }))!;
      await prisma.takedown.create({ data: { itemId: one.id, target: 'book-one', reason: 'mine' } });
      const res = await del({ actorId: alice, identifiers: ['book-one'] });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(/reported/);
      expect((await del({ actorId: admin, identifiers: ['book-one'] })).statusCode).toBe(200);
      // the report outlives the item, under its name
      expect(await prisma.takedown.findMany({ select: { target: true, itemId: true, reason: true } })).toEqual([
        { target: 'book-one', itemId: null, reason: 'mine' },
      ]);
    });

    it('refuses an item that is being imported or sent', async () => {
      await makeItem('book-one', alice, 100);
      await prisma.$executeRawUnsafe(
        `INSERT INTO items.item_push_job (id, identifier, "requestedById", status) VALUES ('${randomUUID()}', 'book-one', '${alice}', 'running')`,
      );
      const res = await del({ actorId: alice, identifiers: ['book-one'] });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(/being sent to archive\.org/);
    });

    it('deletes an empty collection, never one with items in it or a community collection', async () => {
      await makeItem('alices-shelf', alice, 0, { mediatype: 'collection' });
      await makeItem('book-one', alice, 10, { collection: ['alices-shelf'] });
      await makeItem('opensource_media', null, 0, { mediatype: 'collection' });
      const full = await del({ actorId: alice, identifiers: ['alices-shelf'] });
      expect(full.statusCode).toBe(409);
      expect(full.json().error).toMatch(/still has one item in it/);
      expect((await del({ actorId: admin, identifiers: ['opensource_media'] })).json().error).toMatch(/community collections/);
      // together with what is in it, it can go
      expect((await del({ actorId: alice, identifiers: ['alices-shelf', 'book-one'] })).statusCode).toBe(200);
      expect(await exists('alices-shelf')).toBe(false);
    });

    it('removes stored contents nothing points at any more, and keeps shared ones', async () => {
      await makeItem('book-one', alice, 100);
      const sha = (await prisma.fileRevision.findFirst({ where: { item: { identifier: 'book-one' } } }))!.payloadSha256;
      // bob has a file with the very same content
      await repo.ensureItem({ identifier: 'bobs-copy', createIfAbsent: true, createdById: bob, metadata: { title: ['copy'], mediatype: ['texts'] } });
      await repo.putFileRevision({ identifier: 'bobs-copy', filename: 'a.bin', sha256: sha, md5: 'a'.repeat(32), sha1: 'b'.repeat(40), size: 100n });
      const gone: string[] = [];
      const store = { delete: async (s: string) => void gone.push(s) };

      const first = await deleteItems(prisma, { actorId: alice, identifiers: ['book-one'] });
      expect(first.ok && first.contents).toEqual([sha]);
      expect(await reclaimBlobs(prisma, store, [sha])).toBe(0);
      const second = await deleteItems(prisma, { actorId: bob, identifiers: ['bobs-copy'] });
      expect(second.ok).toBe(true);
      expect(await reclaimBlobs(prisma, store, [sha])).toBe(1);
      expect(gone).toEqual([sha]);
    });

    it('removes many contents a few at a time across the process, and one failing does not stop the rest', async () => {
      const shas = Array.from({ length: 30 }, (_, i) => i.toString(16).padStart(64, '0'));
      const gone: string[] = [];
      const failed: string[] = [];
      let running = 0;
      let most = 0;
      const store = {
        delete: async (s: string) => {
          running += 1;
          most = Math.max(most, running);
          await new Promise((r) => setTimeout(r, 5));
          running -= 1;
          if (s === shas[3]) throw new Error('store down');
          gone.push(s);
        },
      };
      const both = await Promise.all([
        reclaimBlobs(prisma, store, shas.slice(0, 15), (_e, s) => void failed.push(s)),
        reclaimBlobs(prisma, store, shas.slice(15), (_e, s) => void failed.push(s)),
      ]);
      expect(both[0] + both[1]).toBe(29);
      expect(failed).toEqual([shas[3]]);
      expect([...gone].sort()).toEqual(shas.filter((s) => s !== shas[3]).sort());
      expect(most).toBeGreaterThan(1);
      // two deletes at once share the same few lanes
      expect(most).toBeLessThanOrEqual(RECLAIM_LANES);
    });

    it('answers once the items are gone, without waiting for their stored contents to be removed', async () => {
      await makeItem('book-one', alice, 100);
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const asked: string[] = [];
      store.delete = async (s: string) => {
        asked.push(s);
        await held;
      };
      try {
        const res = await del({ actorId: alice, identifiers: ['book-one'] });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ deleted: 1, bytes: '100' });
        expect(await exists('book-one')).toBe(false);
        await vi.waitFor(() => expect(asked).toHaveLength(1));
      } finally {
        release();
      }
    });

    it('answers nothing without the web app’s signature', async () => {
      await makeItem('book-one', alice, 100);
      expect((await call('/internal/admin-items/delete', { actorId: alice, identifiers: ['book-one'] }, false)).statusCode).toBe(404);
      expect(await exists('book-one')).toBe(true);
    });
  });

  describe('renaming files and moving them into folders', () => {
    const rename = (body: Record<string, unknown>) => call('/internal/admin-items/rename-files', body);
    const names = async (identifier: string) =>
      (await prisma.itemFile.findMany({ where: { item: { identifier } }, orderBy: { filename: 'asc' } })).map((f) => f.filename);

    it('renames a file, keeps its content and versions, and writes it down', async () => {
      await makeItem('book-one', alice, 100);
      const before = await prisma.fileRevision.findFirst({ where: { item: { identifier: 'book-one' } } });
      const res = await rename({ actorId: alice, identifier: 'book-one', moves: [{ from: 'a.bin', to: 'scans/first page.bin' }] });
      expect(res.statusCode).toBe(200);
      expect(res.json().renamed).toEqual([{ from: 'a.bin', to: 'scans/first page.bin' }]);
      expect(await names('book-one')).toEqual(['scans/first page.bin']);
      const after = await prisma.fileRevision.findFirst({ where: { item: { identifier: 'book-one' } } });
      expect(after).toMatchObject({ id: before!.id, payloadSha256: before!.payloadSha256, fileId: before!.fileId });
      expect(await quotaOf(alice)).toEqual({ stored: 100, reserved: 0 });
      const audit = await prisma.auditLog.findFirst({ where: { action: 'item.file.rename' } });
      expect(audit).toMatchObject({ actor: alice, target: 'book-one' });
      expect(audit!.detail).toMatchObject({ from: 'a.bin', to: 'scans/first page.bin', own: true });
    });

    it('takes the files made from it along, and leaves a locked file where it is', async () => {
      await makeItem('tape', alice, 0);
      const src = await put('tape', 'talk.mp3', 50);
      await repo.putFileRevision({ identifier: 'tape', filename: 'talk.png', sha256: 'c'.repeat(64), md5: 'c'.repeat(32), sha1: 'c'.repeat(40), size: 5n, source: 'derivative', derivedFromId: src.id });
      await repo.putFileRevision({ identifier: 'tape', filename: 'talk2.png', sha256: 'd'.repeat(64), md5: 'd'.repeat(32), sha1: 'd'.repeat(40), size: 5n, source: 'derivative', derivedFromId: src.id });
      const item = (await prisma.item.findUnique({ where: { identifier: 'tape' } }))!;
      await prisma.metadataField.create({ data: { itemId: item.id, key: 'locked-file', value: 'talk.mp3', idx: 0 } });

      const locked = await rename({ actorId: alice, identifier: 'tape', moves: [{ from: 'talk.mp3', to: '2019/talk.mp3' }] });
      expect(locked.statusCode).toBe(409);
      expect(locked.json().error).toMatch(/is locked/);
      expect(await names('tape')).toEqual(['talk.mp3', 'talk.png', 'talk2.png']);

      // A locked copy made from it stops the rename too: it would leave its lock behind.
      await prisma.metadataField.updateMany({ where: { itemId: item.id, key: 'locked-file' }, data: { value: 'talk.png' } });
      const lockedCopy = await rename({ actorId: alice, identifier: 'tape', moves: [{ from: 'talk.mp3', to: '2019/talk.mp3' }] });
      expect(lockedCopy.statusCode).toBe(409);
      expect(lockedCopy.json().error).toMatch(/talk\.png.*locked/);
      expect(await names('tape')).toEqual(['talk.mp3', 'talk.png', 'talk2.png']);

      await prisma.metadataField.deleteMany({ where: { itemId: item.id, key: 'locked-file' } });
      const res = await rename({ actorId: alice, identifier: 'tape', moves: [{ from: 'talk.mp3', to: '2019/talk.mp3' }] });
      expect(res.statusCode).toBe(200);
      expect(await names('tape')).toEqual(['2019/talk.mp3', '2019/talk.png', 'talk2.png']);
    });

    it('refuses a name that is taken, a bad name and the bookkeeping files, and changes nothing', async () => {
      await makeItem('book-one', alice, 100);
      await put('book-one', 'b.bin', 1);
      const cases: Array<[{ from: string; to: string }[], number]> = [
        [[{ from: 'a.bin', to: 'b.bin' }], 409],
        [[{ from: 'a.bin', to: 'c.bin' }, { from: 'b.bin', to: 'c.bin' }], 409],
        [[{ from: 'a.bin', to: '../x' }], 400],
        [[{ from: 'a.bin', to: 'x//y' }], 400],
        [[{ from: 'a.bin', to: 'book-one_meta.xml' }], 400],
        [[{ from: 'book-one_files.xml', to: 'x.xml' }], 403],
        [[{ from: 'gone.bin', to: 'x.bin' }], 404],
        [[{ from: 'b.bin', to: 'ok.bin' }, { from: 'a.bin', to: 'b.bin' }], 409],
      ];
      for (const [moves, status] of cases) {
        expect((await rename({ actorId: alice, identifier: 'book-one', moves })).statusCode, JSON.stringify(moves)).toBe(status);
      }
      expect(await names('book-one')).toEqual(['a.bin', 'b.bin']);
      expect(await prisma.auditLog.count({ where: { action: 'item.file.rename' } })).toBe(0);
    });

    it('is for the uploader and staff; anyone else hears the item does not exist', async () => {
      await makeItem('book-one', alice, 100);
      const move = [{ from: 'a.bin', to: 'z.bin' }];
      const other = await rename({ actorId: bob, identifier: 'book-one', moves: move });
      expect(other.statusCode).toBe(404);
      expect(other.json()).toEqual((await rename({ actorId: bob, identifier: 'no-such-item', moves: move })).json());
      expect((await rename({ actorId: admin, identifier: 'book-one', moves: move })).statusCode).toBe(200);
      expect(await names('book-one')).toEqual(['z.bin']);
    });

    it('leaves an item a moderator made unavailable alone', async () => {
      await makeItem('book-one', alice, 100);
      await prisma.item.update({ where: { identifier: 'book-one' }, data: { darkenedAt: new Date() } });
      expect((await rename({ actorId: admin, identifier: 'book-one', moves: [{ from: 'a.bin', to: 'z.bin' }] })).statusCode).toBe(451);
    });
  });

  it('is for administrators and owners only', async () => {
    await makeItem('book-one', alice, 100);
    const mod = (await prisma.user.create({ data: { name: 'mod', email: 'mod@x.test', role: 'moderator', emailVerified: true } })).id;
    for (const actorId of [mod, alice, 'nobody']) {
      const res = await transfer({ actorId, toUserId: bob, items: [{ identifier: 'book-one', ownerId: alice }] });
      expect(res.statusCode).toBe(403);
    }
    expect(await ownerOf('book-one')).toBe(alice);
    const owner = (await prisma.user.create({ data: { name: 'own', email: 'own@x.test', role: 'owner', emailVerified: true } })).id;
    expect((await transfer({ actorId: owner, toUserId: bob, items: [{ identifier: 'book-one', ownerId: alice }] })).statusCode).toBe(200);
  });

  it('only moves to an account that can upload, and never changes that account', async () => {
    await makeItem('book-one', alice, 100);
    const unverified = await prisma.user.create({ data: { name: 'new', email: 'new@x.test', role: 'uploader', emailVerified: false } });
    const viewer = await prisma.user.create({ data: { name: 'view', email: 'view@x.test', role: 'viewer', emailVerified: true } });
    for (const to of [unverified.id, viewer.id]) {
      const res = await transfer({ actorId: admin, toUserId: to, items: [{ identifier: 'book-one', ownerId: alice }] });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(/cannot upload yet/);
    }
    expect((await transfer({ actorId: admin, toUserId: 'gone', items: [{ identifier: 'book-one', ownerId: alice }] })).statusCode).toBe(404);
    expect(await ownerOf('book-one')).toBe(alice);
    const after = await prisma.user.findMany({ where: { id: { in: [unverified.id, viewer.id] } }, orderBy: { name: 'asc' } });
    expect(after.map((u) => [u.role, u.emailVerified])).toEqual([['uploader', false], ['viewer', true]]);
  });

  it('refuses an empty or oversized selection', async () => {
    expect((await transfer({ actorId: admin, toUserId: bob, items: [] })).statusCode).toBe(400);
    const many = Array.from({ length: 201 }, (_, i) => ({ identifier: `item-${i}`, ownerId: alice }));
    expect((await transfer({ actorId: admin, toUserId: bob, items: many })).statusCode).toBe(400);
    expect((await transfer({ actorId: admin, toUserId: bob, items: [{ identifier: '../x', ownerId: alice }] })).statusCode).toBe(400);
  });

  describe('an upload that is under way while its item is moved', () => {
    const CAP = 1000;

    it('charges the account that has the item when the upload finishes, and frees the reservation', async () => {
      await start(CAP);
      await makeItem('book-one', alice, 100);
      // the upload begins: alice owns the item, so room is reserved on her account
      const held = await repo.reserveStorage({ userId: alice, cap: CAP, maxUploadBytes: 0, currentRevisionSize: 0n, declaredSize: 200n });
      expect(await quotaOf(alice)).toEqual({ stored: 100, reserved: 200 });
      // … the item is moved …
      expect((await transfer({ actorId: admin, toUserId: bob, items: [{ identifier: 'book-one', ownerId: alice }] })).statusCode).toBe(200);
      expect(await quotaOf(alice)).toEqual({ stored: 0, reserved: 200 });
      expect(await quotaOf(bob)).toEqual({ stored: 100, reserved: 0 });
      // … and the upload finishes, still naming alice
      await put('book-one', 'b.bin', 200, { userId: alice, cap: CAP, reservedCharge: held.charge });
      expect(await quotaOf(alice)).toEqual({ stored: 0, reserved: 0 });
      expect(await quotaOf(bob)).toEqual({ stored: 300, reserved: 0 });
      expect(await sumOf(bob)).toBe(300);
    });

    it('checks the limit of the account that has the item now', async () => {
      await start(CAP);
      await makeItem('book-one', alice, 100);
      await makeItem('bobs-own', bob, 700);
      const held = await repo.reserveStorage({ userId: alice, cap: CAP, maxUploadBytes: 0, currentRevisionSize: 0n, declaredSize: 300n });
      expect((await transfer({ actorId: admin, toUserId: bob, items: [{ identifier: 'book-one', ownerId: alice }] })).statusCode).toBe(200);
      // alice had the room, bob does not: 800 + 300 > 1000
      await expect(put('book-one', 'b.bin', 300, { userId: alice, cap: CAP, reservedCharge: held.charge })).rejects.toBeInstanceOf(QuotaExceededError);
      expect(await quotaOf(bob)).toEqual({ stored: 800, reserved: 0 });
      // the upload route then gives the reservation back, as after any refused upload
      await repo.releaseStorageReservation(alice, held.charge);
      expect(await quotaOf(alice)).toEqual({ stored: 0, reserved: 0 });
    });

    it('keeps both totals right when the two happen at the same moment', async () => {
      await start(CAP);
      for (let round = 0; round < 8; round += 1) {
        const id = `race-${round}`;
        await makeItem(id, alice, 10);
        const held = await repo.reserveStorage({ userId: alice, cap: CAP, maxUploadBytes: 0, currentRevisionSize: 0n, declaredSize: 20n });
        const [moved] = await Promise.all([
          transfer({ actorId: admin, toUserId: bob, items: [{ identifier: id, ownerId: alice }] }),
          put(id, 'b.bin', 20, { userId: alice, cap: CAP, reservedCharge: held.charge }),
        ]);
        expect(moved.statusCode).toBe(200);
        expect(await ownerOf(id)).toBe(bob);
        const a = await quotaOf(alice);
        const b = await quotaOf(bob);
        expect(a).toEqual({ stored: await sumOf(alice), reserved: 0 });
        expect(b).toEqual({ stored: await sumOf(bob), reserved: 0 });
        expect(b.stored).toBe((round + 1) * 30);
      }
    });

    it('still charges the owner as before when nothing moved', async () => {
      await start(CAP);
      await makeItem('book-one', alice, 100);
      const held = await repo.reserveStorage({ userId: alice, cap: CAP, maxUploadBytes: 0, currentRevisionSize: 0n, declaredSize: 200n });
      await put('book-one', 'b.bin', 200, { userId: alice, cap: CAP, reservedCharge: held.charge });
      expect(await quotaOf(alice)).toEqual({ stored: 300, reserved: 0 });
      await expect(put('book-one', 'c.bin', 800, { userId: alice, cap: CAP, reservedCharge: 0n })).rejects.toBeInstanceOf(QuotaExceededError);
    });
  });

  describe('putting items into a collection', () => {
    beforeEach(async () => {
      await makeItem('the-shelf', null, 0, { mediatype: 'collection' });
      await makeItem('book-one', alice, 10, { collection: ['opensource'] });
      await makeItem('book-two', bob, 10, { collection: ['opensource', 'the-shelf'] });
      await makeItem('book-three', alice, 10);
    });

    it('adds the collection once, keeps what was there, and leaves the uploader alone', async () => {
      const body = { actorId: admin, collection: 'the-shelf', action: 'add', identifiers: ['book-one', 'book-two', 'book-three', 'not-there'] };
      const res = await collection(body);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ changed: 2, unchanged: 1, collection: { identifier: 'the-shelf', title: 'Title of the-shelf' } });
      expect(res.json().refused).toEqual([{ identifier: 'not-there', reason: 'This item does not exist any more.' }]);
      expect(await collectionsOf('book-one')).toEqual(['opensource', 'the-shelf']);
      expect(await collectionsOf('book-two')).toEqual(['opensource', 'the-shelf']);
      expect(await collectionsOf('book-three')).toEqual(['the-shelf']);
      expect(await ownerOf('book-one')).toBe(alice);

      const again = await collection(body);
      expect(again.json()).toMatchObject({ changed: 0, unchanged: 3 });
      expect(await collectionsOf('book-one')).toEqual(['opensource', 'the-shelf']);
      const audit = await prisma.auditLog.findMany({ where: { action: 'item.collection.add' }, orderBy: { target: 'asc' } });
      expect(audit.map((a) => [a.actor, a.target, (a.detail as { collection: string }).collection])).toEqual([
        [admin, 'book-one', 'the-shelf'], [admin, 'book-three', 'the-shelf'],
      ]);
      // what the item's own page reads
      expect((await repo.getItem('book-one'))!.metadata['collection']).toEqual(['opensource', 'the-shelf']);
    });

    it('takes items out again', async () => {
      const res = await collection({ actorId: admin, collection: 'the-shelf', action: 'remove', identifiers: ['book-one', 'book-two'] });
      expect(res.json()).toMatchObject({ changed: 1, unchanged: 1, refused: [] });
      expect(await collectionsOf('book-two')).toEqual(['opensource']);
      expect(await collectionsOf('book-one')).toEqual(['opensource']);
      expect(await prisma.auditLog.count({ where: { action: 'item.collection.remove', target: 'book-two' } })).toBe(1);
    });

    it('refuses a collection that is missing, is not a collection, or is unavailable', async () => {
      const ids = ['book-one'];
      const missing = await collection({ actorId: admin, collection: 'no-such-shelf', action: 'add', identifiers: ids });
      expect(missing.statusCode).toBe(404);
      const notOne = await collection({ actorId: admin, collection: 'book-two', action: 'add', identifiers: ids });
      expect(notOne.statusCode).toBe(409);
      expect(notOne.json().error).toMatch(/not a collection/);
      await prisma.item.update({ where: { identifier: 'the-shelf' }, data: { darkenedAt: new Date() } });
      expect((await collection({ actorId: admin, collection: 'the-shelf', action: 'add', identifiers: ids })).statusCode).toBe(409);
      expect(await collectionsOf('book-one')).toEqual(['opensource']);
    });

    it('leaves an unavailable item and the collection itself alone, and does the rest', async () => {
      await prisma.item.update({ where: { identifier: 'book-three' }, data: { darkenedAt: new Date() } });
      const res = await collection({ actorId: admin, collection: 'the-shelf', action: 'add', identifiers: ['book-one', 'book-three', 'the-shelf'] });
      expect(res.json().changed).toBe(1);
      expect((res.json().refused as Array<{ identifier: string }>).map((r) => r.identifier)).toEqual(['book-three', 'the-shelf']);
      expect(await collectionsOf('book-three')).toEqual([]);
    });

    it('is for staff: moderators may, members may not', async () => {
      const mod = (await prisma.user.create({ data: { name: 'mod', email: 'mod@x.test', role: 'moderator', emailVerified: true } })).id;
      expect((await collection({ actorId: alice, collection: 'the-shelf', action: 'add', identifiers: ['book-one'] })).statusCode).toBe(403);
      expect(await collectionsOf('book-one')).toEqual(['opensource']);
      expect((await collection({ actorId: mod, collection: 'the-shelf', action: 'add', identifiers: ['book-one'] })).statusCode).toBe(200);
      expect(await collectionsOf('book-one')).toEqual(['opensource', 'the-shelf']);
    });
  });
});
