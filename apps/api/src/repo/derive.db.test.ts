import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@ia-foss/db';
import { PrismaItemRepository } from './prisma.js';
import { lockedNamesOf } from '../native/lockedFiles.js';
import type { PutRevisionInput } from './types.js';

/**
 * DB-backed PARITY suite for the derive catalog primitives + `derivedFromId` threading (CONTRACT
 * §6/§8, D24). Asserts the Prisma repo behaves exactly like the in-memory double (derive-task.test.ts):
 * create → atomic claim/lease → complete/fail, and a derivative FileRevision that persists its
 * `file_revision.derivedFromId` link to the original.
 *
 * Gated on `ITEMS_TEST_DATABASE_URL` (unset ⇒ the whole suite skips so the default run stays green):
 *   ITEMS_TEST_DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items_test" \
 *     pnpm exec vitest run src/repo/derive.db.test.ts
 */

const TEST_DB_URL = process.env.ITEMS_TEST_DATABASE_URL;

if (TEST_DB_URL) {
  const name = new URL(TEST_DB_URL).pathname.replace(/^\//, '').replace(/\?.*$/, '');
  if (!name.endsWith('_test')) {
    throw new Error(
      `Refusing to run destructive DB tests against "${name}": the database name must end in _test.`,
    );
  }
}

const describeDb = TEST_DB_URL ? describe : describe.skip;

const original = (identifier: string, filename: string, size: number): PutRevisionInput => ({
  identifier,
  filename,
  sha256: `sha256-${identifier}-${filename}`,
  md5: `md5-${identifier}-${filename}`,
  sha1: `sha1-${identifier}-${filename}`,
  size: BigInt(size),
  source: 'original',
});

describeDb('PrismaItemRepository derive catalog + lineage (CONTRACT §6/§8, D24)', () => {
  let prisma: PrismaClient;
  let repo: PrismaItemRepository;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await prisma.$connect();
    repo = new PrismaItemRepository(prisma);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE items.item, items.item_file, items.file_revision, items.metadata_field, ' +
        'items.derive_task, items.takedown, items.quota, items.audit_log RESTART IDENTITY CASCADE;',
    );
  });

  it('create → claim (atomic CAS + lease) → complete', async () => {
    await repo.ensureItem({ identifier: 'd1', mediatype: 'texts', visibility: 'public', createIfAbsent: true });
    const orig = await repo.putFileRevision(original('d1', 'book.txt', 10));

    const task = await repo.createDeriveTask({
      identifier: 'd1',
      cmd: 'derive:fulltext',
      module: 'fulltext',
      moduleVersion: '1.0.0',
      inputRevision: orig.id,
    });
    expect(task.status).toBe('queued');
    expect(task.inputRevision).toBe(orig.id);

    const claimed = await repo.claimDeriveTask(task.taskId, { fencingToken: 123n, leaseMs: 60_000, now: 2_000 });
    expect(claimed).not.toBeNull();
    expect(claimed!.status).toBe('running');
    expect(claimed!.attempts).toBe(1);
    expect(claimed!.fencingToken).toBe(123n);
    expect(claimed!.leaseExpires?.getTime()).toBe(62_000);

    // A second claim finds no queued row → null (CAS on status='queued').
    const second = await repo.claimDeriveTask(task.taskId, { fencingToken: 124n, leaseMs: 60_000 });
    expect(second).toBeNull();

    await repo.completeDeriveTask(task.taskId, { fencingToken: 123n });
    const row = await prisma.deriveTask.findUniqueOrThrow({ where: { taskId: task.taskId } });
    expect(row.status).toBe('completed');
    expect(row.finishedAt).not.toBeNull();
  });

  it('failDeriveTask records the error and status', async () => {
    await repo.ensureItem({ identifier: 'd2', mediatype: 'texts', visibility: 'public', createIfAbsent: true });
    await repo.putFileRevision(original('d2', 'a.txt', 3));
    const task = await repo.createDeriveTask({ identifier: 'd2', cmd: 'c', module: 'm', moduleVersion: '1' });
    await repo.claimDeriveTask(task.taskId, { fencingToken: 9n, leaseMs: 1000 });
    await repo.failDeriveTask(task.taskId, 'boom', { fencingToken: 9n });
    const row = await prisma.deriveTask.findUniqueOrThrow({ where: { taskId: task.taskId } });
    expect(row.status).toBe('failed');
    expect(row.error).toBe('boom');
  });

  it('putFileRevision persists derivedFromId linking a derivative to its original', async () => {
    await repo.ensureItem({ identifier: 'd3', mediatype: 'texts', visibility: 'public', createIfAbsent: true });
    const orig = await repo.putFileRevision(original('d3', 'book.txt', 20));

    const deriv = await repo.putFileRevision({
      identifier: 'd3',
      filename: '__ia_fulltext.txt',
      sha256: 'sha256-d3-derived',
      md5: 'md5-d3-derived',
      sha1: 'sha1-d3-derived',
      size: 18n,
      source: 'derivative',
      format: 'Text',
      derivedFromId: orig.id,
    });
    expect(deriv.source).toBe('derivative');
    expect(deriv.derivedFromId).toBe(orig.id);

    // The column is persisted, and the self-relation resolves to the original.
    const row = await prisma.fileRevision.findUniqueOrThrow({
      where: { id: deriv.id! },
      include: { derivedFrom: true },
    });
    expect(row.derivedFromId).toBe(orig.id);
    expect(row.derivedFrom?.id).toBe(orig.id);
    expect(row.source).toBe('derivative');

    // Read-back through getItem exposes the lineage; the original has none.
    const item = await repo.getItem('d3');
    expect(item!.files.get('__ia_fulltext.txt')!.currentRevision!.derivedFromId).toBe(orig.id);
    expect(item!.files.get('book.txt')!.currentRevision!.derivedFromId).toBeUndefined();
  });

  it('a lock on a file covers what was made from it, by the lineage read back from the database', async () => {
    await repo.ensureItem({
      identifier: 'd4', mediatype: 'texts', visibility: 'public',
      metadata: { 'locked-file': ['book.txt'] }, createIfAbsent: true,
    });
    const orig = await repo.putFileRevision(original('d4', 'book.txt', 20));
    await repo.putFileRevision(original('d4', 'notes.txt', 5));
    const derived = (filename: string, parent: string | undefined) =>
      repo.putFileRevision({
        identifier: 'd4', filename, sha256: `sha256-${filename}`, md5: `md5-${filename}`,
        sha1: `sha1-${filename}`, size: 18n, source: 'derivative',
        ...(parent !== undefined ? { derivedFromId: parent } : {}),
      });
    await derived('__ia_fulltext.txt', orig.id);
    await derived('plain-copy.txt', orig.id);
    // The original is uploaded again: the copies still point at its FIRST revision.
    await repo.putFileRevision(original('d4', 'book.txt', 21));
    const item = (await repo.getItem('d4'))!;
    expect([...lockedNamesOf(item)].sort()).toEqual(['__ia_fulltext.txt', 'book.txt', 'plain-copy.txt']);
  });
});
