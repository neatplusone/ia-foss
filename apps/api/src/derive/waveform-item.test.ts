import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { MediaType } from '@ia-foss/core';
import { InMemoryItemRepository } from '../repo/memory.js';
import { createTempBlobStore } from '../storage/blobStore.js';
import { createDefaultDeriverRegistry } from './registry.js';
import { processDeriveJob } from './runner.js';
import { rederiveItem } from './rederive.js';

/**
 * The track waveform end to end through the runner (in-memory repo + temp blob store + the real
 * default derivers): which uploads get a `{track}.png`, how it is listed, and which existing
 * pictures are left alone. Needs `ffmpeg` on PATH (skipped without one), except the cases where
 * nothing is decoded at all.
 */

type Store = ReturnType<typeof createTempBlobStore>;
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const fixture = (name: string) => fs.readFile(fileURLToPath(new URL(`./derivers/fixtures/${name}`, import.meta.url)));

async function setup(mediatype: MediaType = 'audio', metadata?: Record<string, string[]>) {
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

async function put(
  repo: InMemoryItemRepository,
  blobStore: Store,
  filename: string,
  bytes: Buffer,
  source: 'original' | 'derivative' = 'original',
) {
  const sealed = await blobStore.put(Readable.from(bytes));
  const rev = await repo.putFileRevision({
    identifier: 'it',
    filename,
    sha256: sealed.sha256,
    md5: sealed.md5,
    sha1: sealed.sha1,
    size: BigInt(sealed.size),
    source,
    ...(source === 'derivative' ? { format: 'PNG' } : {}),
  });
  return { job: { identifier: 'it', filename, sha256: sealed.sha256 }, rev };
}

const fileOf = async (repo: InMemoryItemRepository, name: string) => (await repo.getItem('it'))!.files.get(name);

describe('track waveform ({track}.png) — nothing decoded', () => {
  it("an item that already has the track's picture (an archive.org import) is left alone: no task, no decoding", async () => {
    const { repo, blobStore, deps } = await setup();
    // Not sound at all: decoding it would fail, so passing shows it was never attempted.
    const track = await put(repo, blobStore, 'cd/song.flac', Buffer.from('not really audio'));
    const theirs = await put(repo, blobStore, 'cd/song.png', Buffer.from('archive.org waveform'), 'derivative');
    const res = await processDeriveJob(deps, track.job);
    expect(res.produced).toBe(0);
    expect(res.alreadyPresent).toBe(1);
    expect(res.taskIds).toHaveLength(0);
    const png = (await fileOf(repo, 'cd/song.png'))!;
    expect(png.revisions).toHaveLength(1);
    expect(png.currentRevision!.sha256).toBe(theirs.job.sha256);
  });

  it('a picture of that name a person uploaded is never replaced', async () => {
    const { repo, blobStore, deps } = await setup();
    const track = await put(repo, blobStore, 'song.mp3', Buffer.from('not really audio'));
    const own = await put(repo, blobStore, 'song.png', Buffer.from('a cover someone uploaded'));
    const res = await processDeriveJob(deps, track.job);
    expect(res.taskIds).toHaveLength(0);
    expect((await fileOf(repo, 'song.png'))!.currentRevision!.sha256).toBe(own.job.sha256);
  });

  it('a locked sound file gets no waveform', async () => {
    const { repo, blobStore, deps } = await setup('audio', { 'locked-file': ['song.wav'] });
    const track = await put(repo, blobStore, 'song.wav', await fixture('tone.wav'));
    expect((await processDeriveJob(deps, track.job)).skipped).toBe('locked');
    expect(await fileOf(repo, 'song.png')).toBeUndefined();
  });

  it('a sound file outside an audio item gets none', async () => {
    const { repo, blobStore, deps } = await setup('movies');
    const track = await put(repo, blobStore, 'song.wav', await fixture('tone.wav'));
    expect((await processDeriveJob(deps, track.job)).skipped).toBe('no-deriver');
  });
});

describe.skipIf(!hasFfmpeg)('track waveform ({track}.png) — with ffmpeg', () => {
  it('an uploaded track: a "PNG" derivative beside it, linked to it; running again changes nothing', async () => {
    const { repo, blobStore, deps } = await setup();
    const { job, rev } = await put(repo, blobStore, 'cd1/01 Tone.flac', await fixture('tone.flac'));
    const res = await processDeriveJob(deps, job);
    expect(res.produced).toBe(1);
    expect(res.taskIds).toHaveLength(1);
    const task = repo.getDeriveTask(res.taskIds[0]!);
    expect(task?.module).toBe('waveform');
    expect(task?.status).toBe('completed');
    const png = (await fileOf(repo, 'cd1/01 Tone.png'))!.currentRevision!;
    expect(png.source).toBe('derivative');
    expect(png.format).toBe('PNG');
    expect(png.state).toBe('complete');
    expect(png.derivedFromId).toBe(rev.id);
    // No thumbnail is made from the waveform, and a second run decodes nothing.
    expect(await fileOf(repo, '__ia_thumb.jpg')).toBeUndefined();
    const again = await processDeriveJob(deps, job);
    expect(again).toMatchObject({ produced: 0, alreadyPresent: 1, taskIds: [] });
    expect((await fileOf(repo, 'cd1/01 Tone.png'))!.revisions).toHaveLength(1);
  });

  it('is redrawn when the track is replaced with new sound', async () => {
    const { repo, blobStore, deps } = await setup();
    const v1 = await put(repo, blobStore, 'song.wav', await fixture('tone.wav'));
    await processDeriveJob(deps, v1.job);
    const first = (await fileOf(repo, 'song.png'))!.currentRevision!;
    const v2 = await put(repo, blobStore, 'song.wav', await fixture('stereo.flac'));
    expect((await processDeriveJob(deps, v2.job)).produced).toBe(1);
    const png = (await fileOf(repo, 'song.png'))!;
    expect(png.revisions).toHaveLength(2);
    expect(png.currentRevision!.derivedFromId).toBe(v2.rev.id);
    expect(png.currentRevision!.sha256).not.toBe(first.sha256);
    // A late job for the old bytes does nothing.
    expect((await processDeriveJob(deps, v1.job)).skipped).toBe('stale');
  });

  it('two uploads of one name (song.flac + song.wav) share one picture and do not fight over it', async () => {
    const { repo, blobStore, deps } = await setup();
    const flac = await put(repo, blobStore, 'song.flac', await fixture('tone.flac'));
    const wav = await put(repo, blobStore, 'song.wav', await fixture('tone.wav'));
    expect((await processDeriveJob(deps, flac.job)).produced).toBe(1);
    expect(await processDeriveJob(deps, wav.job)).toMatchObject({ produced: 0, alreadyPresent: 1, taskIds: [] });
    const res = await rederiveItem(deps, 'it');
    expect(res).toMatchObject({ files: 2, produced: 0, alreadyPresent: 2, failed: [] });
    const png = (await fileOf(repo, 'song.png'))!;
    expect(png.revisions).toHaveLength(1);
    expect(png.currentRevision!.derivedFromId).toBe(flac.rev.id);
  });

  it('re-derive draws the waveforms an item is missing; a broken track fails alone', async () => {
    const { repo, blobStore, deps } = await setup();
    await put(repo, blobStore, 'a.mp3', await fixture('tone.mp3'));
    await put(repo, blobStore, 'b.ogg', Buffer.from('this is not an ogg file at all'));
    await put(repo, blobStore, 'c.m4a', await fixture('tone.m4a'));
    const res = await rederiveItem(deps, 'it');
    expect(res.files).toBe(3);
    expect(res.produced).toBe(2);
    expect(res.failed.map((f) => f.filename)).toEqual(['b.ogg']);
    expect(await fileOf(repo, 'a.png')).toBeDefined();
    expect(await fileOf(repo, 'b.png')).toBeUndefined();
    expect(await fileOf(repo, 'c.png')).toBeDefined();
  });

  it('a track uploaded again (even the same sound) while it is being decoded: nothing is published for the old upload', async () => {
    const { repo, blobStore, deps } = await setup();
    const bytes = await fixture('tone.wav');
    const track = await put(repo, blobStore, 'song.wav', bytes);
    let again: Awaited<ReturnType<typeof put>> | undefined;
    const racing: Store = Object.create(blobStore) as Store;
    racing.get = async (sha256: string) => {
      const stream = await blobStore.get(sha256);
      if (!again) again = await put(repo, blobStore, 'song.wav', bytes);
      return stream;
    };
    const res = await processDeriveJob({ ...deps, blobStore: racing }, track.job);
    expect(again!.rev.id).not.toBe(track.rev.id);
    expect(res.produced).toBe(0);
    expect(await fileOf(repo, 'song.png')).toBeUndefined();
    // The job for the new upload then draws it.
    expect((await processDeriveJob(deps, again!.job)).produced).toBe(1);
    expect((await fileOf(repo, 'song.png'))!.currentRevision!.derivedFromId).toBe(again!.rev.id);
  });

  it('a picture that arrives while the track is being decoded (an import) is not overwritten', async () => {
    const { repo, blobStore, deps } = await setup();
    const track = await put(repo, blobStore, 'song.wav', await fixture('tone.wav'));
    // The blob store hands the bytes out, then the "import" commits its own picture.
    let theirs: string | undefined;
    const racing: Store = Object.create(blobStore) as Store;
    racing.get = async (sha256: string) => {
      const stream = await blobStore.get(sha256);
      if (sha256 === track.job.sha256 && !theirs) {
        theirs = (await put(repo, blobStore, 'song.png', Buffer.from('archive.org waveform'), 'derivative')).job.sha256;
      }
      return stream;
    };
    const res = await processDeriveJob({ ...deps, blobStore: racing }, track.job);
    expect(res).toMatchObject({ produced: 0, alreadyPresent: 1 });
    expect((await fileOf(repo, 'song.png'))!.currentRevision!.sha256).toBe(theirs);
  });
});
