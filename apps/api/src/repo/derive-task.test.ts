import { describe, expect, it } from 'vitest';
import { Readable } from 'node:stream';
import { InMemoryItemRepository } from './memory.js';
import { createTempBlobStore } from '../storage/blobStore.js';

/**
 * Repo-layer unit tests for the derive catalog primitives + the `derivedFromId` threading, on the
 * in-memory double (no DB needed). The Prisma repo mirrors this exact contract (parity suite
 * `derive.db.test.ts`, gated on ITEMS_TEST_DATABASE_URL).
 */

async function seedOriginal(repo: InMemoryItemRepository) {
  const blobStore = createTempBlobStore();
  await repo.ensureItem({ identifier: 'it', mediatype: 'texts', visibility: 'public', createIfAbsent: true });
  const sealed = await blobStore.put(Readable.from(Buffer.from('original', 'utf8')));
  const orig = await repo.putFileRevision({
    identifier: 'it',
    filename: 'f.txt',
    sha256: sealed.sha256,
    md5: sealed.md5,
    sha1: sealed.sha1,
    size: BigInt(sealed.size),
    source: 'original',
  });
  return orig;
}

describe('DeriveTask repo primitives (in-memory)', () => {
  it('creates a queued task, then claims it atomically with a lease + fencing token', async () => {
    const repo = new InMemoryItemRepository();
    const orig = await seedOriginal(repo);

    const task = await repo.createDeriveTask({
      identifier: 'it',
      cmd: 'derive:fulltext',
      module: 'fulltext',
      moduleVersion: '1.0.0',
      inputRevision: orig.id,
    });
    expect(task.status).toBe('queued');
    expect(task.attempts).toBe(0);
    expect(task.inputRevision).toBe(orig.id);
    expect(task.fencingToken).toBeNull();

    const claimed = await repo.claimDeriveTask(task.taskId, { fencingToken: 42n, leaseMs: 60_000, now: 1_000 });
    expect(claimed).not.toBeNull();
    expect(claimed!.status).toBe('running');
    expect(claimed!.attempts).toBe(1);
    expect(claimed!.fencingToken).toBe(42n);
    expect(claimed!.leaseExpires?.getTime()).toBe(61_000);
    expect(claimed!.startedAt?.getTime()).toBe(1_000);
  });

  it('a second claim of an already-running task returns null (CAS on status=queued)', async () => {
    const repo = new InMemoryItemRepository();
    await seedOriginal(repo);
    const task = await repo.createDeriveTask({ identifier: 'it', cmd: 'c', module: 'm', moduleVersion: '1' });

    const first = await repo.claimDeriveTask(task.taskId, { fencingToken: 1n, leaseMs: 1000 });
    const second = await repo.claimDeriveTask(task.taskId, { fencingToken: 2n, leaseMs: 1000 });
    expect(first).not.toBeNull();
    expect(second).toBeNull();
  });

  it('completes a task, guarded by the fencing token', async () => {
    const repo = new InMemoryItemRepository();
    await seedOriginal(repo);
    const task = await repo.createDeriveTask({ identifier: 'it', cmd: 'c', module: 'm', moduleVersion: '1' });
    await repo.claimDeriveTask(task.taskId, { fencingToken: 7n, leaseMs: 1000 });

    // A stale holder (wrong token) cannot complete it.
    await repo.completeDeriveTask(task.taskId, { fencingToken: 999n });
    expect(repo.getDeriveTask(task.taskId)?.status).toBe('running');

    // The real holder completes it.
    await repo.completeDeriveTask(task.taskId, { fencingToken: 7n });
    expect(repo.getDeriveTask(task.taskId)?.status).toBe('completed');
    expect(repo.getDeriveTask(task.taskId)?.finishedAt).not.toBeNull();
  });

  it('fails a task, recording the error', async () => {
    const repo = new InMemoryItemRepository();
    await seedOriginal(repo);
    const task = await repo.createDeriveTask({ identifier: 'it', cmd: 'c', module: 'm', moduleVersion: '1' });
    await repo.claimDeriveTask(task.taskId, { fencingToken: 5n, leaseMs: 1000 });
    await repo.failDeriveTask(task.taskId, 'exploded', { fencingToken: 5n });
    const t = repo.getDeriveTask(task.taskId);
    expect(t?.status).toBe('failed');
    expect(t?.error).toBe('exploded');
  });

  it('createDeriveTask throws for an unknown item', async () => {
    const repo = new InMemoryItemRepository();
    await expect(
      repo.createDeriveTask({ identifier: 'ghost', cmd: 'c', module: 'm', moduleVersion: '1' }),
    ).rejects.toThrow(/item not found/);
  });
});

describe('putFileRevision derivedFromId threading (in-memory)', () => {
  it('links a derivative revision to its parent original', async () => {
    const repo = new InMemoryItemRepository();
    const blobStore = createTempBlobStore();
    const orig = await seedOriginal(repo);

    const sealed = await blobStore.put(Readable.from(Buffer.from('derived', 'utf8')));
    const deriv = await repo.putFileRevision({
      identifier: 'it',
      filename: '__ia_fulltext.txt',
      sha256: sealed.sha256,
      md5: sealed.md5,
      sha1: sealed.sha1,
      size: BigInt(sealed.size),
      source: 'derivative',
      format: 'Text',
      derivedFromId: orig.id,
    });

    expect(deriv.source).toBe('derivative');
    expect(deriv.derivedFromId).toBe(orig.id);

    // Read back through getItem: the lineage survives a round-trip.
    const item = await repo.getItem('it');
    const rev = item!.files.get('__ia_fulltext.txt')!.currentRevision!;
    expect(rev.derivedFromId).toBe(orig.id);
    // The original carries no parent link.
    expect(item!.files.get('f.txt')!.currentRevision!.derivedFromId).toBeUndefined();
  });
});
