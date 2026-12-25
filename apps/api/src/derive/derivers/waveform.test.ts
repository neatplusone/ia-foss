import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import type { DeriveContext, DeriveInput } from '@ia-foss/core';
import { FfmpegMissingError, decodeArgs, decodeToPcm } from '../ffmpeg.js';
import { waveformNameFor, waveformNames } from '../names.js';
import type { StreamingDeriveContext } from '../types.js';
import {
  MAX_SOURCE_BYTES,
  WAVE_HEIGHT,
  WAVE_WIDTH,
  WaveformAccumulator,
  createWaveformDeriver,
  waveformDeriver,
  TempBudget,
  tempBudgetBytes,
} from './waveform.js';

/**
 * Waveform deriver tests. The drawing (samples → picture) is pure and always runs. Decoding needs
 * an `ffmpeg` on PATH and is skipped without one; the tiny sound files in `fixtures/` (half a
 * second of a 440 Hz tone at 0.8 of full scale that fades in over its first half, one per format) were made with ffmpeg. The limits are
 * exercised with stand-in programs, so they run everywhere a POSIX shell does.
 */

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

const baseInput = (over: Partial<DeriveInput>): DeriveInput => ({
  identifier: 'album',
  filename: 'tone.wav',
  mediatype: 'audio',
  sha256: 'a'.repeat(64),
  size: 1000n,
  ...over,
});

function ctxFor(bytes: Buffer): StreamingDeriveContext {
  return {
    readOriginal: async () => {
      throw new Error('the waveform deriver must read the original as a stream');
    },
    openOriginal: async () => Readable.from([bytes]),
  };
}

/** `samples` samples of a sine at `amplitude` (0..1), 16-bit. */
function sine(samples: number, amplitude: number): Buffer {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    buf.writeInt16LE(Math.round(Math.sin(i / 5) * amplitude * 32767), i * 2);
  }
  return buf;
}

/** The alpha of every pixel of a waveform PNG, row by row. */
async function alphaOf(png: Buffer): Promise<{ at: (x: number, y: number) => number }> {
  const meta = await sharp(png).metadata();
  expect(meta.format).toBe('png');
  expect(meta.width).toBe(WAVE_WIDTH);
  expect(meta.height).toBe(WAVE_HEIGHT);
  expect(meta.hasAlpha).toBe(true);
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  // Opaque black wherever it is not cut out: every colour channel is 0.
  let coloured = 0;
  for (let p = 0; p < data.length; p += info.channels) {
    for (let c = 0; c < info.channels - 1; c += 1) if (data[p + c] !== 0) coloured += 1;
  }
  expect(coloured).toBe(0);
  return { at: (x, y) => data[(y * info.width + x) * info.channels + info.channels - 1]! };
}

/** Rows cut out (alpha below half) in column `x`. */
function cutRows(a: { at: (x: number, y: number) => number }, x: number): number {
  let n = 0;
  for (let y = 0; y < WAVE_HEIGHT; y += 1) if (a.at(x, y) < 128) n += 1;
  return n;
}

const madeDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-waveform-test-'));
  madeDirs.push(dir);
  return dir;
}
/** A stand-in for ffmpeg: a shell script that ignores its arguments. */
async function standIn(script: string): Promise<string> {
  const file = path.join(await tempDir(), 'fake-ffmpeg');
  await fs.writeFile(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return file;
}
afterEach(async () => {
  for (const dir of madeDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe('waveformNameFor', () => {
  it('names the picture after the sound file, beside it', () => {
    expect(waveformNameFor('song.flac')).toBe('song.png');
    expect(waveformNameFor('album/01 Song.mp3')).toBe('album/01 Song.png');
    expect(waveformNameFor('a.b.wav')).toBe('a.b.png');
    expect(waveformNameFor('v1.0/track')).toBe('v1.0/track.png');
    expect(waveformNameFor('dir/.hidden')).toBe('dir/.hidden.png');
  });

  it('lists the waveform names of an item: one per sound file', () => {
    const names = waveformNames(['cd/01.flac', 'cd/01.png', 'cover.jpg', 'talk.MP3', 'notes.txt']);
    expect([...names].sort()).toEqual(['cd/01.png', 'talk.png']);
  });
});

describe('waveformDeriver.appliesTo', () => {
  it('applies to every sound format the player plays, in an audio item', () => {
    for (const ext of ['mp3', 'm4a', 'm4b', 'ogg', 'oga', 'opus', 'flac', 'wav', 'aac', 'wma', 'FLAC']) {
      expect(waveformDeriver.appliesTo(baseInput({ filename: `cd1/song.${ext}` }))).toBe(true);
    }
  });

  it('does not apply outside audio items, nor to files that are not sound', () => {
    for (const mediatype of ['texts', 'image', 'movies', 'software', 'data']) {
      expect(waveformDeriver.appliesTo(baseInput({ mediatype }))).toBe(false);
    }
    for (const filename of ['cover.jpg', 'song.png', 'notes.txt', 'tune.mid', 'film.mp4', 'wav']) {
      expect(waveformDeriver.appliesTo(baseInput({ filename }))).toBe(false);
    }
  });

  it('does not apply to an empty file or one over the size limit', () => {
    expect(waveformDeriver.appliesTo(baseInput({ size: 0n }))).toBe(false);
    expect(waveformDeriver.appliesTo(baseInput({ size: MAX_SOURCE_BYTES }))).toBe(true);
    expect(waveformDeriver.appliesTo(baseInput({ size: MAX_SOURCE_BYTES + 1n }))).toBe(false);
  });

  it('names its output up front', () => {
    expect(waveformDeriver.outputNames?.(baseInput({ filename: 'a/b.flac' }))).toEqual(['a/b.png']);
  });
});

describe('WaveformAccumulator', () => {
  it('draws opaque black with the wave cut out, mirrored, the whole track across the width', async () => {
    const acc = new WaveformAccumulator();
    acc.push(sine(40_000, 0.5)); // first half: half scale
    acc.push(Buffer.alloc(40_000 * 2)); // second half: silence
    expect(acc.samples).toBe(80_000);
    const a = await alphaOf(await acc.toPng());
    // Loud half: cut out a little over half the height around the centre, black beyond.
    const loud = cutRows(a, 200);
    expect(loud).toBeGreaterThan(100);
    expect(loud).toBeLessThan(120);
    expect(a.at(200, 99)).toBe(0);
    expect(a.at(200, 100)).toBe(0);
    expect(a.at(200, 2)).toBe(255);
    expect(a.at(200, 197)).toBe(255);
    // Mirrored about the centre line.
    for (let d = 0; d < 100; d += 1) expect(a.at(200, 99 - d)).toBe(a.at(200, 100 + d));
    // Silent half: only the centre line.
    expect(cutRows(a, 600)).toBe(2);
    expect(a.at(600, 99)).toBe(0);
    expect(a.at(600, 90)).toBe(255);
  });

  it('gives the same picture however the samples are split into chunks', () => {
    const pcm = Buffer.concat([sine(5_000, 0.9), sine(5_000, 0.2)]);
    const whole = new WaveformAccumulator();
    whole.push(pcm);
    const pieces = new WaveformAccumulator();
    for (let i = 0; i < pcm.length; ) {
      const n = 1 + ((i * 7) % 13); // odd and even sizes: samples get split across chunks
      pieces.push(pcm.subarray(i, i + n));
      i += n;
    }
    pieces.push(Buffer.alloc(0));
    expect(pieces.samples).toBe(whole.samples);
    expect(pieces.render().equals(whole.render())).toBe(true);
  });

  it('keeps its shape over a long track (memory stays fixed while slices are merged)', async () => {
    const acc = new WaveformAccumulator();
    const loud = sine(50_000, 0.8);
    const quiet = sine(50_000, 0.1);
    for (let i = 0; i < 30; i += 1) acc.push(loud); // 1.5 M samples
    for (let i = 0; i < 30; i += 1) acc.push(quiet); // 1.5 M samples
    expect(acc.samples).toBe(3_000_000);
    const a = await alphaOf(await acc.toPng());
    expect(cutRows(a, 100)).toBeGreaterThan(130);
    expect(cutRows(a, 390)).toBeGreaterThan(130);
    expect(cutRows(a, 410)).toBeLessThan(40);
    expect(cutRows(a, 790)).toBeLessThan(40);
  });

  it('draws a clip shorter than the picture is wide', async () => {
    const acc = new WaveformAccumulator();
    acc.push(sine(100, 1));
    const a = await alphaOf(await acc.toPng());
    expect(a.at(0, 99)).toBe(0);
    expect(a.at(799, 100)).toBe(0);
  });

  it('refuses to draw nothing', () => {
    expect(() => new WaveformAccumulator().render()).toThrow(/no sound/);
  });
});

describe('ffmpeg call', () => {
  it('is a fixed argument list: local files only, sound formats only, nothing from the upload', () => {
    const args = decodeArgs('/work/ia-waveform-x/input');
    expect(args).toContain('-nostdin');
    expect(args[args.indexOf('-protocol_whitelist') + 1]).toBe('file');
    expect(args[args.indexOf('-format_whitelist') + 1]).toBe('mp3,flac,wav,ogg,mov,aac,asf');
    expect(args[args.indexOf('-i') + 1]).toBe('file:/work/ia-waveform-x/input');
    expect(args.at(-1)).toBe('pipe:1');
    // The whitelists are input options: they must come before `-i`.
    expect(args.indexOf('-codec_whitelist')).toBeLessThan(args.indexOf('-i'));
  });

  it('reports a missing ffmpeg as such', async () => {
    const limits = { ffmpegPath: '/nonexistent/ffmpeg', timeoutMs: 5000, maxOutputBytes: 1000 };
    await expect(decodeToPcm('/dev/null', () => undefined, limits)).rejects.toBeInstanceOf(FfmpegMissingError);
  });

  it('kills a decode that runs past its time, and says not to retry', async () => {
    const ffmpegPath = await standIn('exec sleep 30');
    const started = Date.now();
    const err = await decodeToPcm('/dev/null', () => undefined, {
      ffmpegPath,
      timeoutMs: 200,
      maxOutputBytes: 1000,
    }).catch((e: Error) => e);
    expect((err as Error).name).toBe('UnrecoverableError');
    expect((err as Error).message).toMatch(/longer than/);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('kills a decode that produces more sound than allowed', async () => {
    const ffmpegPath = await standIn('exec cat /dev/zero');
    let seen = 0;
    const err = await decodeToPcm('/dev/null', (c) => void (seen += c.length), {
      ffmpegPath,
      timeoutMs: 20_000,
      maxOutputBytes: 1_000_000,
    }).catch((e: Error) => e);
    expect((err as Error).name).toBe('UnrecoverableError');
    expect((err as Error).message).toMatch(/larger than 1000000 bytes/);
    expect(seen).toBeLessThanOrEqual(1_000_000);
  });

  it('survives a flood of error output and keeps only a short message', async () => {
    const ffmpegPath = await standIn('head -c 8000000 /dev/zero | tr "\\0" "x" >&2; exit 3');
    const err = await decodeToPcm('/dev/null', () => undefined, {
      ffmpegPath,
      timeoutMs: 20_000,
      maxOutputBytes: 1000,
    }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/exit 3/);
    expect((err as Error).message.length).toBeLessThan(500);
  });

  it('fails when the program exits with an error', async () => {
    const ffmpegPath = await standIn('echo "Invalid data found when processing input" >&2; exit 1');
    await expect(
      decodeToPcm('/dev/null', () => undefined, { ffmpegPath, timeoutMs: 5000, maxOutputBytes: 1000 }),
    ).rejects.toThrow(/could not decode.*Invalid data/);
  });
});

describe('waveformDeriver.run', () => {
  it('cleans its working folder up after a failure, and removes stale ones', async () => {
    const workRoot = await tempDir();
    const stale = path.join(workRoot, 'job-old');
    await fs.mkdir(stale);
    await fs.writeFile(path.join(stale, 'input'), 'left behind');
    const hourAgo = new Date(Date.now() - 3600_000);
    await fs.utimes(stale, hourAgo, hourAgo);
    await fs.mkdir(path.join(workRoot, 'job-running-now'));
    const deriver = createWaveformDeriver({ ffmpegPath: await standIn('exit 1'), workRoot });
    await expect(deriver.run(baseInput({}), ctxFor(Buffer.from('x')))).rejects.toThrow(/could not decode/);
    expect(await fs.readdir(workRoot)).toEqual(['job-running-now']);
  });

  it('refuses a working folder that is a link to somewhere else', async () => {
    const elsewhere = await tempDir();
    const link = path.join(await tempDir(), 'work');
    await fs.symlink(elsewhere, link);
    const deriver = createWaveformDeriver({ ffmpegPath: await standIn('exit 0'), workRoot: link });
    await expect(deriver.run(baseInput({}), ctxFor(Buffer.from('x')))).rejects.toThrow(/not a directory/);
  });

  it('gives up on a store that never hands the file over', async () => {
    const never: StreamingDeriveContext = {
      readOriginal: async () => Buffer.alloc(0),
      openOriginal: () => new Promise<Readable>(() => undefined),
    };
    const workRoot = await tempDir();
    const deriver = createWaveformDeriver({ ffmpegPath: await standIn('exit 0'), workRoot, timeoutMs: 150 });
    const err = await deriver.run(baseInput({}), never).catch((e: Error) => e);
    expect((err as Error).name).toBe('UnrecoverableError');
    expect(await fs.readdir(workRoot)).toEqual([]);
  });

  it('still works under a plain core context (bytes instead of a stream)', async () => {
    const plain: DeriveContext = { readOriginal: async () => Buffer.from('x') };
    const deriver = createWaveformDeriver({ ffmpegPath: await standIn('printf "\\001\\100\\001\\100"'), workRoot: await tempDir() });
    const [out] = await deriver.run(baseInput({ filename: 'a/tone.wav' }), plain);
    expect(out!.filename).toBe('a/tone.png');
  });

  describe.skipIf(!hasFfmpeg)('with ffmpeg', () => {
    const fixture = (name: string) => fs.readFile(path.join(FIXTURES, name));

    for (const name of ['tone.wav', 'tone.mp3', 'tone.flac', 'tone.ogg', 'tone.opus', 'tone.m4a', 'tone.aac', 'tone.wma']) {
      it(`draws ${name}: a PNG beside the file, the fade-in visible`, async () => {
        const workRoot = await tempDir();
        const deriver = createWaveformDeriver({ workRoot });
        const outputs = await deriver.run(baseInput({ filename: `set/${name}` }), ctxFor(await fixture(name)));
        expect(outputs).toHaveLength(1);
        const out = outputs[0]!;
        expect(out.filename).toBe('set/tone.png');
        expect(out.format).toBe('PNG');
        expect(out.replace).toBeUndefined();
        expect(out.bytes.length).toBeLessThan(100_000);
        const a = await alphaOf(out.bytes);
        // The tone fades in and is loud after (how loud, and how much silence the format adds at
        // either end, varies with the codec): thin near the start, tall later.
        const cols = Array.from({ length: WAVE_WIDTH }, (_, x) => cutRows(a, x));
        const tallest = Math.max(...cols);
        expect(tallest).toBeGreaterThan(60);
        expect(cols[40]!).toBeLessThan(tallest / 2);
        expect(cols.slice(400, 700).filter((n) => n > tallest * 0.7).length).toBeGreaterThan(100);
        // Nothing left in the working folder.
        expect(await fs.readdir(workRoot)).toEqual([]);
      });
    }

    it('mixes stereo down and ignores an embedded cover picture', async () => {
      const deriver = createWaveformDeriver({ workRoot: await tempDir() });
      for (const name of ['stereo.flac', 'cover.mp3']) {
        const [out] = await deriver.run(baseInput({ filename: name }), ctxFor(await fixture(name)));
        expect(cutRows(await alphaOf(out!.bytes), 600)).toBeGreaterThan(60);
      }
    });

    it('fails on a file that is not sound, whatever its name says', async () => {
      const deriver = createWaveformDeriver({ workRoot: await tempDir() });
      const noise = Buffer.alloc(20_000);
      for (let i = 0; i < noise.length; i += 1) noise[i] = (i * 2654435761) >>> 24;
      await expect(deriver.run(baseInput({ filename: 'noise.flac' }), ctxFor(noise))).rejects.toThrow(/could not decode/);
      const truncated = (await fixture('tone.m4a')).subarray(0, 300);
      await expect(deriver.run(baseInput({ filename: 'cut.m4a' }), ctxFor(truncated))).rejects.toThrow(/could not decode/);
    });

    it('does not follow a playlist or script to other files', async () => {
      const deriver = createWaveformDeriver({ workRoot: await tempDir() });
      const real = path.join(FIXTURES, 'tone.wav');
      const disguised = [
        `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nfile://${real}\n#EXT-X-ENDLIST\n`, // HLS playlist
        `ffconcat version 1.0\nfile '${real}'\n`, // concat script
      ];
      for (const text of disguised) {
        await expect(deriver.run(baseInput({ filename: 'song.mp3' }), ctxFor(Buffer.from(text)))).rejects.toThrow(
          /could not decode/,
        );
      }
    });

    it('stops at the decoded-size limit', async () => {
      const deriver = createWaveformDeriver({ workRoot: await tempDir(), maxPcmBytes: 1000 });
      const err = await deriver.run(baseInput({}), ctxFor(await fixture('tone.wav'))).catch((e: Error) => e);
      expect((err as Error).name).toBe('UnrecoverableError');
    });
  });
});

describe('the disk allowance for working copies', () => {
  it('reads IA_WAVEFORM_TEMP_MB, and keeps the default for anything unusable', () => {
    expect(tempBudgetBytes({ IA_WAVEFORM_TEMP_MB: '100' })).toBe(100n * 1024n * 1024n);
    expect(tempBudgetBytes({})).toBe(2048n * 1024n * 1024n);
    expect(tempBudgetBytes({ IA_WAVEFORM_TEMP_MB: 'lots' })).toBe(2048n * 1024n * 1024n);
    expect(tempBudgetBytes({ IA_WAVEFORM_TEMP_MB: '0' })).toBe(2048n * 1024n * 1024n);
  });

  it('makes a job wait until the copies in progress leave room, then lets it in', async () => {
    const budget = new TempBudget(100n);
    const first = await budget.take(70n, 1000);
    let second: (() => void) | undefined;
    const waiting = budget.take(50n, 1000).then((give) => (second = give));
    await new Promise((r) => setTimeout(r, 20));
    expect(second).toBeUndefined(); // 70 + 50 would be over
    first();
    await waiting;
    expect(second).toBeTypeOf('function');
    second!();
  });

  it('gives up waiting after the time allowed', async () => {
    const budget = new TempBudget(100n);
    const held = await budget.take(70n, 1000);
    await expect(budget.take(50n, 30)).rejects.toThrow(/no room/);
    held();
  });

  it('a file larger than the whole allowance gets no waveform', () => {
    const d = createWaveformDeriver({ tempBytes: 1000n });
    const input = { identifier: 'i', filename: 'a.mp3', mediatype: 'audio', sha256: 's', size: 1001n } as unknown as DeriveInput;
    expect(d.appliesTo(input)).toBe(false);
    expect(d.appliesTo({ ...input, size: 1000n })).toBe(true);
  });
});
