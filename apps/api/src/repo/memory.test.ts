import { describe, expect, it } from 'vitest';

import { InMemoryItemRepository } from './memory.js';
import type { PutRevisionInput } from './types.js';

/**
 * In-memory repo unit tests (CONTRACT §6) — the deterministic, no-DB analogs of behaviours the
 * Prisma repo must also uphold. The DB-backed equivalents live in `prisma.db.test.ts`
 * (gated on ITEMS_TEST_DATABASE_URL).
 */

const rev = (filename: string, size: number): PutRevisionInput => ({
  identifier: 'item',
  filename,
  sha256: `sha256-${filename}`,
  md5: `md5-${filename}`,
  sha1: `sha1-${filename}`,
  size: BigInt(size),
});

describe('InMemoryItemRepository — concurrent putFileRevision size accounting (CONTRACT §6.1)', () => {
  // Task A in-memory analog: two parallel puts for different files on the same item must both be
  // retained (the serialized item_size = sum of both). JS is single-threaded so there is no real
  // TOCTOU here — this pins the contract the Prisma lock enforces under real concurrency.
  it('retains both files after parallel puts; total size = sum of both', async () => {
    const repo = new InMemoryItemRepository();
    await repo.ensureItem({ identifier: 'item', mediatype: 'data', createIfAbsent: true });

    await Promise.all([
      repo.putFileRevision(rev('a.bin', 10)),
      repo.putFileRevision(rev('b.bin', 25)),
    ]);

    const item = await repo.getItem('item');
    expect(item!.files.has('a.bin')).toBe(true);
    expect(item!.files.has('b.bin')).toBe(true);
    let total = 0n;
    for (const f of item!.files.values()) {
      if (f.currentRevision?.state === 'complete') total += f.currentRevision.size;
    }
    expect(total).toBe(35n);
  });
});

describe('InMemoryItemRepository — ensureItem empty-list removes a key (CONTRACT §6.3)', () => {
  // Task B in-memory analog: the metadata-write path expresses a whole-key `remove` by calling
  // ensureItem with that key set to an empty value list. The key must then be gone.
  it('ensureItem({key: []}) removes the key entirely', async () => {
    const repo = new InMemoryItemRepository();
    await repo.ensureItem({
      identifier: 'item',
      mediatype: 'texts',
      metadata: { subject: ['a', 'b'], title: ['Keep Me'] },
      createIfAbsent: true,
    });
    expect((await repo.getItem('item'))!.metadata.subject).toEqual(['a', 'b']);

    await repo.ensureItem({ identifier: 'item', metadata: { subject: [] }, createIfAbsent: false });

    const item = await repo.getItem('item');
    expect(item!.metadata.subject).toBeUndefined();
    // Non-empty keys are untouched by the merge.
    expect(item!.metadata.title).toEqual(['Keep Me']);
  });
});

describe('InMemoryItemRepository — visibility persistence (addendum §SESSION-03)', () => {
  // Visibility lives on the item (the `visibility` COLUMN analog), never as a metadata key.
  it('CREATE defaults to public when no visibility is given', async () => {
    const repo = new InMemoryItemRepository();
    await repo.ensureItem({ identifier: 'vis-default', mediatype: 'texts', createIfAbsent: true });
    expect((await repo.getItem('vis-default'))!.visibility).toBe('public');
  });

  it('CREATE sets private atomically with the owner (never transiently public)', async () => {
    const repo = new InMemoryItemRepository();
    const item = await repo.ensureItem({
      identifier: 'vis-priv',
      mediatype: 'texts',
      visibility: 'private',
      createdById: 'user-A',
      createIfAbsent: true,
    });
    // The very object returned from the create already carries both — one step, no public window.
    expect(item!.visibility).toBe('private');
    expect(item!.createdById).toBe('user-A');
    // And it is NOT stored as a metadata row.
    expect(item!.metadata.visibility).toBeUndefined();
  });

  it('UPDATE changes visibility on an existing item (public → private)', async () => {
    const repo = new InMemoryItemRepository();
    await repo.ensureItem({ identifier: 'vis-up', mediatype: 'texts', visibility: 'public', createIfAbsent: true });
    await repo.ensureItem({ identifier: 'vis-up', visibility: 'private', createIfAbsent: false });
    expect((await repo.getItem('vis-up'))!.visibility).toBe('private');
  });

  it('a merge-only ensureItem (no visibility) leaves existing visibility untouched', async () => {
    const repo = new InMemoryItemRepository();
    await repo.ensureItem({ identifier: 'vis-keep', mediatype: 'texts', visibility: 'unlisted', createIfAbsent: true });
    // Merge metadata only — no `visibility` on the input: the column must not change.
    await repo.ensureItem({ identifier: 'vis-keep', metadata: { title: ['New'] }, createIfAbsent: false });
    const item = await repo.getItem('vis-keep');
    expect(item!.visibility).toBe('unlisted');
    expect(item!.metadata.title).toEqual(['New']);
  });

  it('createdById is never overwritten by a later visibility update', async () => {
    const repo = new InMemoryItemRepository();
    await repo.ensureItem({
      identifier: 'vis-own',
      mediatype: 'texts',
      visibility: 'public',
      createdById: 'user-A',
      createIfAbsent: true,
    });
    await repo.ensureItem({ identifier: 'vis-own', visibility: 'private', createdById: 'user-B', createIfAbsent: false });
    const item = await repo.getItem('vis-own');
    expect(item!.visibility).toBe('private');
    expect(item!.createdById).toBe('user-A'); // owner stamp is create-only (§SESSION-01)
  });
});

describe('InMemoryItemRepository — an item whose kind nobody chose follows its files', () => {
  const put = (identifier: string, filename: string, size: number, source?: 'derivative'): PutRevisionInput => ({
    identifier,
    filename,
    sha256: `s-${filename}`,
    md5: 'm',
    sha1: 'h',
    size: BigInt(size),
    ...(source ? { source } : {}),
  });
  it('re-guesses on upload and delete, never once a kind was given', async () => {
    const repo = new InMemoryItemRepository();
    await repo.ensureItem({ identifier: 'bare', visibility: 'public', createIfAbsent: true });
    await repo.putFileRevision(put('bare', 'clip.mp4', 900));
    await repo.putFileRevision(put('bare', 'clip.flac', 9000, 'derivative'));
    expect((await repo.getItem('bare'))!.mediatype).toBe('movies');
    await repo.deleteFile('bare', 'clip.mp4', false);
    expect((await repo.getItem('bare'))!.mediatype).toBe('data');
    await repo.ensureItem({ identifier: 'told', metadata: { mediatype: ['texts'] }, visibility: 'public', createIfAbsent: true });
    await repo.putFileRevision(put('told', 'clip.mp4', 900));
    expect((await repo.getItem('told'))!.mediatype).toBe('texts');
  });
});
