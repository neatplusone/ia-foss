import { describe, expect, it } from 'vitest';
import { Readable } from 'node:stream';
import { createDeriverRegistry, type Deriver } from '@ia-foss/core';
import { InMemoryItemRepository } from '../repo/memory.js';
import { createTempBlobStore } from '../storage/blobStore.js';
import { fulltextDeriver, FULLTEXT_FILENAME } from './derivers/fulltext.js';
import { processDeriveJob } from './runner.js';

/**
 * Derive RUNNER tests — the transport-free worker core, driven with the in-memory repo + a temp blob
 * store and the real (pure) fulltext deriver. No Redis, no BullMQ, no live DB. Covers: the happy path
 * (derivative committed, `derivedFromId` linked, task completed), idempotent re-runs, the skip paths,
 * and the fail path (task marked failed + job rethrown).
 */

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function seedTextItem(repo: InMemoryItemRepository, blobStore: ReturnType<typeof createTempBlobStore>) {
  await repo.ensureItem({ identifier: 't1', mediatype: 'texts', visibility: 'public', createIfAbsent: true });
  const originalBytes = Buffer.from('Hello world\r\nsecond line\n', 'utf8');
  const sealed = await blobStore.put(Readable.from(originalBytes));
  const origRev = await repo.putFileRevision({
    identifier: 't1',
    filename: 'book.txt',
    sha256: sealed.sha256,
    md5: sealed.md5,
    sha1: sealed.sha1,
    size: BigInt(sealed.size),
    source: 'original',
    format: 'text/plain',
  });
  return { sealed, origRev };
}

describe('processDeriveJob', () => {
  it('commits a derivative linked to its parent, and marks the task completed', async () => {
    const repo = new InMemoryItemRepository();
    const blobStore = createTempBlobStore();
    const registry = createDeriverRegistry([fulltextDeriver]);
    const { sealed, origRev } = await seedTextItem(repo, blobStore);

    const result = await processDeriveJob({ repo, blobStore, registry }, {
      identifier: 't1',
      filename: 'book.txt',
      sha256: sealed.sha256,
    });

    expect(result.skipped).toBeUndefined();
    expect(result.produced).toBe(1);
    expect(result.taskIds).toHaveLength(1);

    const item = await repo.getItem('t1');
    const deriv = item!.files.get(FULLTEXT_FILENAME)!.currentRevision!;
    expect(deriv.source).toBe('derivative');
    expect(deriv.format).toBe('Text');
    // Lineage: the derivative points at the original revision's id.
    expect(deriv.derivedFromId).toBe(origRev.id);

    // The sealed derivative bytes are the normalized full text.
    const buf = await streamToBuffer(await blobStore.get(deriv.sha256));
    expect(buf.toString('utf8')).toBe('Hello world\nsecond line\n');

    // The catalog task was claimed and completed.
    const task = repo.getDeriveTask(result.taskIds[0]!);
    expect(task?.module).toBe('fulltext');
    expect(task?.status).toBe('completed');
    expect(task?.inputRevision).toBe(origRev.id);
    expect(task?.fencingToken).not.toBeNull();
  });

  it('is idempotent: a re-run produces nothing and leaves one derivative', async () => {
    const repo = new InMemoryItemRepository();
    const blobStore = createTempBlobStore();
    const registry = createDeriverRegistry([fulltextDeriver]);
    const { sealed } = await seedTextItem(repo, blobStore);
    const job = { identifier: 't1', filename: 'book.txt', sha256: sealed.sha256 };

    await processDeriveJob({ repo, blobStore, registry }, job);
    const again = await processDeriveJob({ repo, blobStore, registry }, job);

    expect(again.produced).toBe(0);
    expect(again.alreadyPresent).toBe(1);
    const item = await repo.getItem('t1');
    const revs = item!.files.get(FULLTEXT_FILENAME)!.revisions;
    expect(revs).toHaveLength(1); // no revision pile-up
  });

  it('skips when the item is absent', async () => {
    const repo = new InMemoryItemRepository();
    const blobStore = createTempBlobStore();
    const registry = createDeriverRegistry([fulltextDeriver]);
    const res = await processDeriveJob({ repo, blobStore, registry }, {
      identifier: 'nope',
      filename: 'x.txt',
      sha256: 'a'.repeat(64),
    });
    expect(res.skipped).toBe('no-item');
    expect(res.produced).toBe(0);
  });

  it('skips a stale job whose original was replaced since enqueue', async () => {
    const repo = new InMemoryItemRepository();
    const blobStore = createTempBlobStore();
    const registry = createDeriverRegistry([fulltextDeriver]);
    await seedTextItem(repo, blobStore);
    const res = await processDeriveJob({ repo, blobStore, registry }, {
      identifier: 't1',
      filename: 'book.txt',
      sha256: 'c'.repeat(64), // not the current content address
    });
    expect(res.skipped).toBe('stale');
  });

  it('skips when no deriver applies to the file', async () => {
    const repo = new InMemoryItemRepository();
    const blobStore = createTempBlobStore();
    const registry = createDeriverRegistry([fulltextDeriver]);
    await repo.ensureItem({ identifier: 'img1', mediatype: 'image', visibility: 'public', createIfAbsent: true });
    const sealed = await blobStore.put(Readable.from(Buffer.from('not text', 'utf8')));
    await repo.putFileRevision({
      identifier: 'img1',
      filename: 'pic.png',
      sha256: sealed.sha256,
      md5: sealed.md5,
      sha1: sealed.sha1,
      size: BigInt(sealed.size),
      source: 'original',
    });
    const res = await processDeriveJob({ repo, blobStore, registry }, {
      identifier: 'img1',
      filename: 'pic.png',
      sha256: sealed.sha256,
    });
    expect(res.skipped).toBe('no-deriver');
  });

  it('marks the task failed and rethrows when a deriver throws', async () => {
    const repo = new InMemoryItemRepository();
    const blobStore = createTempBlobStore();
    const boom: Deriver = {
      module: 'boom',
      moduleVersion: '0.0.1',
      appliesTo: () => true,
      run: async () => {
        throw new Error('kaboom');
      },
    };
    const registry = createDeriverRegistry([boom]);
    const { sealed } = await seedTextItem(repo, blobStore);

    await expect(
      processDeriveJob({ repo, blobStore, registry }, {
        identifier: 't1',
        filename: 'book.txt',
        sha256: sealed.sha256,
      }),
    ).rejects.toThrow('kaboom');

    // Find the task that was created for this job and assert it was failed with the error recorded.
    const task = repo.getDeriveTask(1n);
    expect(task?.status).toBe('failed');
    expect(task?.error).toBe('kaboom');
  });
});
