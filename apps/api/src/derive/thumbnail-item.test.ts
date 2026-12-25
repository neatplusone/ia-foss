import { describe, expect, it } from 'vitest';
import { lockedNamesOf } from '../native/lockedFiles.js';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import type { MediaType } from '@ia-foss/core';
import { InMemoryItemRepository } from '../repo/memory.js';
import { createTempBlobStore } from '../storage/blobStore.js';
import { createDefaultDeriverRegistry } from './registry.js';
import { THUMB_FILENAME } from './names.js';
import { processDeriveJob } from './runner.js';
import { rederiveItem } from './rederive.js';

/**
 * The item thumbnail end to end through the runner (in-memory repo + temp blob store + the real
 * default derivers): which uploads get an `__ia_thumb.jpg`, which picture it is made from, and that
 * it is listed as a derivative.
 */

type Store = ReturnType<typeof createTempBlobStore>;

async function png(r: number, size = 300): Promise<Buffer> {
  return sharp({ create: { width: size, height: size, channels: 3, background: { r, g: 0, b: 0 } } })
    .png()
    .toBuffer();
}

async function setup(mediatype: MediaType, metadata?: Record<string, string[]>) {
  const repo = new InMemoryItemRepository();
  const blobStore = createTempBlobStore();
  await repo.ensureItem({
    identifier: 'it',
    mediatype,
    visibility: 'public',
    createIfAbsent: true,
    ...(metadata ? { metadata } : {}),
  });
  const deps = { repo, blobStore, registry: createDefaultDeriverRegistry() };
  return { repo, blobStore, deps };
}

async function upload(repo: InMemoryItemRepository, blobStore: Store, filename: string, bytes: Buffer) {
  const sealed = await blobStore.put(Readable.from(bytes));
  const rev = await repo.putFileRevision({
    identifier: 'it',
    filename,
    sha256: sealed.sha256,
    md5: sealed.md5,
    sha1: sealed.sha1,
    size: BigInt(sealed.size),
    source: 'original',
  });
  return { job: { identifier: 'it', filename, sha256: sealed.sha256 }, rev };
}

async function thumbOf(repo: InMemoryItemRepository) {
  return (await repo.getItem('it'))!.files.get(THUMB_FILENAME)?.currentRevision;
}

describe('item thumbnail (__ia_thumb.jpg)', () => {
  it('a single image: listed as a derivative "Item Tile" linked to the picture', async () => {
    const { repo, blobStore, deps } = await setup('image');
    const { job, rev } = await upload(repo, blobStore, 'photo.png', await png(200));
    const res = await processDeriveJob(deps, job);
    expect(res.produced).toBe(1);
    const thumb = (await thumbOf(repo))!;
    expect(thumb.source).toBe('derivative');
    expect(thumb.format).toBe('Item Tile');
    expect(thumb.state).toBe('complete');
    expect(thumb.derivedFromId).toBe(rev.id);
    const chunks: Buffer[] = [];
    for await (const c of await blobStore.get(thumb.sha256)) chunks.push(Buffer.from(c));
    const meta = await sharp(Buffer.concat(chunks)).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(180);
  });

  it('cover art in an audio item gets a thumbnail; the audio file itself makes none', async () => {
    const { repo, blobStore, deps } = await setup('audio');
    const track = await upload(repo, blobStore, 'track.mp3', Buffer.from('not really audio'));
    // The sound file is the waveform deriver's business (and these bytes are not sound, so it
    // fails): whatever it does, no thumbnail comes of it.
    await processDeriveJob(deps, track.job).catch(() => undefined);
    expect(await thumbOf(repo)).toBeUndefined();
    const cover = await upload(repo, blobStore, 'cover.jpg', await sharp(await png(90)).jpeg().toBuffer());
    expect((await processDeriveJob(deps, cover.job)).produced).toBe(1);
    expect((await thumbOf(repo))!.derivedFromId).toBe(cover.rev.id);
  });

  it('PDF, video and plain data make no thumbnail', async () => {
    for (const [mediatype, filename] of [
      ['texts', 'book.pdf'],
      ['movies', 'film.mp4'],
      ['data', 'records.zip'],
    ] as const) {
      const { repo, blobStore, deps } = await setup(mediatype);
      const { job } = await upload(repo, blobStore, filename, Buffer.from('bytes'));
      const res = await processDeriveJob(deps, job);
      expect(res.produced).toBe(0);
      expect(await thumbOf(repo)).toBeUndefined();
    }
  });

  it('several pictures: one thumbnail, from the first in name order, whichever job runs first', async () => {
    const { repo, blobStore, deps } = await setup('image');
    const p10 = await upload(repo, blobStore, 'page10.png', await png(10));
    const p2 = await upload(repo, blobStore, 'page2.png', await png(20));
    expect((await processDeriveJob(deps, p10.job)).skipped).toBe('no-deriver');
    expect((await processDeriveJob(deps, p2.job)).produced).toBe(1);
    const item = (await repo.getItem('it'))!;
    expect(item.files.get(THUMB_FILENAME)!.revisions).toHaveLength(1);
    expect(item.files.get(THUMB_FILENAME)!.currentRevision!.derivedFromId).toBe(p2.rev.id);
  });

  it('follows the representative: an earlier-sorting picture added later replaces the thumbnail', async () => {
    const { repo, blobStore, deps } = await setup('image');
    const b = await upload(repo, blobStore, 'b.png', await png(30));
    await processDeriveJob(deps, b.job);
    expect((await thumbOf(repo))!.derivedFromId).toBe(b.rev.id);
    const a = await upload(repo, blobStore, 'a.png', await png(40));
    expect((await processDeriveJob(deps, a.job)).produced).toBe(1);
    expect((await thumbOf(repo))!.derivedFromId).toBe(a.rev.id);
    // Re-running either job changes nothing.
    const again = await processDeriveJob(deps, a.job);
    expect(again.produced).toBe(0);
    expect(again.alreadyPresent).toBe(1);
    expect((await processDeriveJob(deps, b.job)).skipped).toBe('no-deriver');
    expect((await repo.getItem('it'))!.files.get(THUMB_FILENAME)!.revisions).toHaveLength(2);
  });

  it('is remade when the picture is overwritten with new bytes', async () => {
    const { repo, blobStore, deps } = await setup('image');
    const v1 = await upload(repo, blobStore, 'a.png', await png(50));
    await processDeriveJob(deps, v1.job);
    const first = (await thumbOf(repo))!.sha256;
    const v2 = await upload(repo, blobStore, 'a.png', await png(250));
    expect((await processDeriveJob(deps, v2.job)).produced).toBe(1);
    const thumb = (await thumbOf(repo))!;
    expect(thumb.derivedFromId).toBe(v2.rev.id);
    expect(thumb.sha256).not.toBe(first);
  });

  it('never replaces an __ia_thumb.jpg that was uploaded or imported as a file', async () => {
    const { repo, blobStore, deps } = await setup('image');
    const own = await upload(repo, blobStore, THUMB_FILENAME, await sharp(await png(60)).jpeg().toBuffer());
    expect((await processDeriveJob(deps, own.job)).skipped).toBe('no-deriver');
    const a = await upload(repo, blobStore, 'a.png', await png(70));
    const res = await processDeriveJob(deps, a.job);
    expect(res.produced).toBe(0);
    expect(res.alreadyPresent).toBe(1);
    const thumb = (await thumbOf(repo))!;
    expect(thumb.source).toBe('original');
    expect(thumb.sha256).toBe(own.job.sha256);
  });

  it('a locked picture is never the thumbnail; the next unlocked one is', async () => {
    const { repo, blobStore, deps } = await setup('image', { 'locked-file': ['a.png'] });
    const a = await upload(repo, blobStore, 'a.png', await png(80));
    const b = await upload(repo, blobStore, 'b.png', await png(90));
    expect((await processDeriveJob(deps, a.job)).skipped).toBe('locked');
    expect((await processDeriveJob(deps, b.job)).produced).toBe(1);
    expect((await thumbOf(repo))!.derivedFromId).toBe(b.rev.id);
  });
});

describe('a picture locked AFTER its thumbnail was made', () => {
  it('the thumbnail is locked with it, until one is made from the next unlocked picture', async () => {
    const { repo, blobStore, deps } = await setup('image');
    const a = await upload(repo, blobStore, 'a.png', await png(80));
    const b = await upload(repo, blobStore, 'b.png', await png(90));
    expect((await processDeriveJob(deps, a.job)).produced).toBe(1);
    expect(lockedNamesOf((await repo.getItem('it'))!).size).toBe(0);

    await repo.ensureItem({ identifier: 'it', metadata: { 'locked-file': ['a.png'] }, createIfAbsent: false });
    expect([...lockedNamesOf((await repo.getItem('it'))!)].sort()).toEqual([THUMB_FILENAME, 'a.png']);

    // The next run for the item makes the thumbnail from b.png, which anyone may see.
    expect((await processDeriveJob(deps, b.job)).produced).toBe(1);
    expect((await thumbOf(repo))!.derivedFromId).toBe(b.rev.id);
    expect([...lockedNamesOf((await repo.getItem('it'))!)]).toEqual(['a.png']);
  });
});

describe('rederiveItem (items uploaded before the worker ran)', () => {
  it('makes the missing thumbnail, is a no-op the second time, and ignores unknown items', async () => {
    const { repo, blobStore, deps } = await setup('software');
    await upload(repo, blobStore, 'disk.zip', Buffer.from('zip'));
    const shot = await upload(repo, blobStore, 'screenshot.png', await png(100));
    const first = await rederiveItem(deps, 'it');
    expect(first).toMatchObject({ files: 2, produced: 1, failed: [] });
    expect((await thumbOf(repo))!.derivedFromId).toBe(shot.rev.id);
    const second = await rederiveItem(deps, 'it');
    // The thumbnail is a derivative, so it is not counted as a file to derive from.
    expect(second).toMatchObject({ files: 2, produced: 0, alreadyPresent: 1, failed: [] });
    expect(await rederiveItem(deps, 'ghost')).toMatchObject({ files: 0, produced: 0 });
  });

  it('reports a file whose deriver fails and still handles the rest', async () => {
    const { repo, blobStore, deps } = await setup('texts');
    await upload(repo, blobStore, 'a.png', Buffer.from('this is not a png'));
    await upload(repo, blobStore, 'notes.txt', Buffer.from('hello\n'));
    const res = await rederiveItem(deps, 'it');
    expect(res.failed.map((f) => f.filename)).toEqual(['a.png']);
    expect(res.produced).toBe(1); // the full text
    expect(await thumbOf(repo)).toBeUndefined();
  });
});
