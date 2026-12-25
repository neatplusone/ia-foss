import { createWriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import sharp from 'sharp';
import type { DeriveContext, DeriveInput, DerivedOutput } from '@ia-foss/core';
import { DecodeLimitError, decodeToPcm } from '../ffmpeg.js';
import { isSoundFile, waveformNameFor } from '../names.js';
import type { PlanningDeriver, RefreshableOutput, StreamingDeriveContext } from '../types.js';

/**
 * Waveform deriver (archive.org parity: the `{track}.png` it makes beside every uploaded sound
 * file, format "PNG"). The audio player stretches the picture under its seek bar over a white box
 * and a grey "played so far" box, so the picture is OPAQUE BLACK WITH THE WAVE CUT OUT: transparent
 * where the sound is, the whole track across the width, mirrored about the centre line.
 *
 * One per uploaded sound file of an `audio` item, named after the upload and placed beside it,
 * linked to it as its original. That is exactly where the web app looks
 * (`apps/web/app/details/[identifier]/audio.ts` `waveformOf`), what its download box leaves out
 * (`download-options.ts` `waveformPictures`) and what never becomes a cover (`lib/preview.ts`
 * `pickAudioCovers`). A `{track}.png` that is already there (an item brought over from archive.org
 * has archive.org's own; a person may have uploaded one) is kept; the one exception is a waveform
 * made here from an earlier version of the same file, which is redrawn when the file is replaced.
 *
 * The sound is decoded by ffmpeg in a child process (`../ffmpeg.ts`: fixed arguments, local file
 * only, sound formats only, time and size caps) and folded as it streams into a fixed-size table,
 * so neither the file nor the decoded sound is ever held in memory.
 */

/** The picture's size, as archive.org's. */
export const WAVE_WIDTH = 800;
export const WAVE_HEIGHT = 200;

/** Rows from the centre line to the edge. */
const HALF = WAVE_HEIGHT / 2;

/** Slices of the track kept while decoding. When all are in use neighbours are merged in pairs, so
 *  a finished track is described by between half and all of them (20 to 40 for each column of the
 *  picture), whatever its length. */
const MAX_SLICES = 32768;

/** Samples per slice at the start (doubles at every merge). */
const FIRST_SLICE_SAMPLES = 2;

/**
 * How a sample's loudness becomes a height: (loudness / full scale) to this power, of the half
 * height. Slightly under 1, so quiet passages stand a little taller than in strict proportion.
 * Fitted to archive.org's own picture of a track (`booster-diskmag-hun/B1_1.png`, made from
 * `B1_1.flac`): with 0.85 the heights of our picture of the same file match theirs to within a few
 * rows across the track; in strict proportion (1) its quiet intro came out at 60% of their height.
 */
const HEIGHT_POWER = 0.85;

/** Largest upload a waveform is made for. The file is copied to a working folder for ffmpeg, so
 *  this is also the most disk one job uses. A bigger file simply gets no waveform. */
export const MAX_SOURCE_BYTES = 2n * 1024n * 1024n * 1024n;

/** Megabytes of disk the working copies of ALL waveform jobs of one worker process may take
 *  together, when `IA_WAVEFORM_TEMP_MB` does not say. Equal to the largest single file, so two
 *  jobs at once never hold more than one job could. */
const DEFAULT_TEMP_MB = 2048;

/** The disk allowance for working copies, in bytes (`IA_WAVEFORM_TEMP_MB`, at least 1 MB). */
export function tempBudgetBytes(env: NodeJS.ProcessEnv = process.env): bigint {
  const mb = Number(env.IA_WAVEFORM_TEMP_MB);
  return BigInt(Number.isFinite(mb) && mb >= 1 ? Math.floor(mb) : DEFAULT_TEMP_MB) * 1024n * 1024n;
}

/**
 * Shares the disk allowance between the jobs running at once: a job states its file's size before
 * copying it and waits its turn when the copies in progress leave no room. So the working folder
 * never holds more than the allowance, however many jobs the worker runs side by side.
 */
export class TempBudget {
  private used = 0n;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly limit: bigint) {}

  /** Room for `bytes`, or a rejection after `waitMs`. Resolves to the function that gives it back. */
  async take(bytes: bigint, waitMs: number): Promise<() => void> {
    const deadline = Date.now() + waitMs;
    while (this.used + bytes > this.limit && this.used > 0n) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('no room in the waveform working folder: other files are being read');
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.waiting.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, left);
        this.waiting.add(wake);
      });
    }
    this.used += bytes;
    let given = false;
    return () => {
      if (given) return;
      given = true;
      this.used -= bytes;
      for (const wake of [...this.waiting]) wake();
    };
  }
}

/** Time allowed for one file, waiting for room, copy and decoding together. Under the 5-minute task lease. */
const DEFAULT_TIMEOUT_MS = 4 * 60_000;

/** Most decoded sound accepted: 8 GiB of 16-bit stereo, about 12 hours at 44.1 kHz. */
const DEFAULT_MAX_PCM_BYTES = 8 * 1024 * 1024 * 1024;

/** All working folders live in this one folder of the temp directory, which belongs to this user
 *  alone; nothing else is ever looked at or removed. One job's folder is `job-XXXXXX` inside it;
 *  ones left behind by a killed worker are removed once they are older than any job can be. */
const WORK_PARENT = 'ia-foss-waveform';
const WORK_PREFIX = 'job-';
const STALE_WORK_MS = 30 * 60_000;

/**
 * Folds a stream of signed 16-bit samples (the channels interleaved, all drawn over one another)
 * into a bounded table: the loudest sample of each slice of the track. Memory is fixed (64 KB)
 * however long the track is.
 */
export class WaveformAccumulator {
  /** Loudest absolute sample of each slice, 0..32768. */
  private readonly peaks = new Uint16Array(MAX_SLICES);
  private sliceSamples = FIRST_SLICE_SAMPLES;
  /** Index of the slice being filled, and how many samples it holds. */
  private slice = 0;
  private fill = 0;
  /** The first byte of a sample split across two chunks, or -1. */
  private carry = -1;
  private total = 0;

  /** Samples folded so far. */
  get samples(): number {
    return this.total;
  }

  push(chunk: Buffer): void {
    let i = 0;
    if (this.carry >= 0 && chunk.length > 0) {
      this.add((((chunk[0]! << 8) | this.carry) << 16) >> 16);
      this.carry = -1;
      i = 1;
    }
    const end = i + ((chunk.length - i) & ~1);
    for (; i < end; i += 2) this.add(chunk.readInt16LE(i));
    if (end < chunk.length) this.carry = chunk[end]!;
  }

  private add(sample: number): void {
    if (this.fill === this.sliceSamples) {
      this.slice += 1;
      this.fill = 0;
      if (this.slice === MAX_SLICES) this.mergePairs();
    }
    const loud = sample < 0 ? -sample : sample;
    if (loud > this.peaks[this.slice]!) this.peaks[this.slice] = loud;
    this.fill += 1;
    this.total += 1;
  }

  /** Halve the number of slices in use: each pair of neighbours becomes one. */
  private mergePairs(): void {
    const p = this.peaks;
    const half = MAX_SLICES / 2;
    for (let s = 0; s < half; s += 1) p[s] = Math.max(p[2 * s]!, p[2 * s + 1]!);
    p.fill(0, half);
    this.slice = half;
    this.sliceSamples *= 2;
  }

  /**
   * The picture as raw 2-channel pixels (grey, alpha), row by row: grey always 0 (black), alpha 0
   * where the wave is. Full-scale sound reaches the edge (see {@link HEIGHT_POWER} for the rows in
   * between). A column covers several
   * slices; a row is cut out in proportion to how many of them are at least that loud, so the body
   * of the sound is solid and the peaks above it fade out, as in archive.org's pictures.
   */
  render(): Buffer {
    if (this.total === 0) throw new Error('no sound to draw');
    const used = this.slice + (this.fill > 0 ? 1 : 0);
    const px = Buffer.alloc(WAVE_WIDTH * WAVE_HEIGHT * 2);
    for (let p = 1; p < px.length; p += 2) px[p] = 255;
    for (let x = 0; x < WAVE_WIDTH; x += 1) {
      const from = Math.min(used - 1, Math.floor((x * used) / WAVE_WIDTH));
      const to = Math.max(from + 1, Math.min(used, Math.floor(((x + 1) * used) / WAVE_WIDTH)));
      for (let d = 0; d < HALF; d += 1) {
        // Row 0 (beside the centre line) is always part of the wave; the outermost row needs
        // full scale.
        const needed = 32768 * Math.pow(d / HALF, 1 / HEIGHT_POWER);
        let reaching = 0;
        for (let s = from; s < to; s += 1) if (this.peaks[s]! >= needed) reaching += 1;
        if (reaching === 0) break;
        const alpha = 255 - Math.round((255 * reaching) / (to - from));
        px[((HALF - 1 - d) * WAVE_WIDTH + x) * 2 + 1] = alpha;
        px[((HALF + d) * WAVE_WIDTH + x) * 2 + 1] = alpha;
      }
    }
    return px;
  }

  /** The picture as a PNG (8-bit grey + alpha, as archive.org's). */
  async toPng(): Promise<Buffer> {
    return sharp(this.render(), { raw: { width: WAVE_WIDTH, height: WAVE_HEIGHT, channels: 2 } })
      .toColourspace('b-w')
      .png({ compressionLevel: 9 })
      .toBuffer();
  }
}

export interface WaveformOptions {
  /** The ffmpeg binary. Default: `IA_FFMPEG_PATH`, else `ffmpeg` on PATH. */
  ffmpegPath?: string;
  /** Time allowed for one file (copy + decoding). */
  timeoutMs?: number;
  /** Most bytes of decoded sound accepted. */
  maxPcmBytes?: number;
  /** The folder working folders are made in; it must be for this alone (stale ones in it are
   *  removed). Default: `IA_WAVEFORM_TMPDIR`, else `ia-foss-waveform` in the system temp
   *  directory (`TMPDIR`). */
  workRoot?: string;
  /** Disk all working copies may take together. Default: `IA_WAVEFORM_TEMP_MB` (2048). */
  tempBytes?: bigint;
}

/**
 * The folder working folders are made in: created for this user alone if missing, refused if it is
 * anything but a real directory owned by this user (somebody else's, or a link elsewhere).
 */
async function ensureWorkRoot(root: string): Promise<void> {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const st = await fs.lstat(root);
  const uid = process.getuid?.();
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) {
    throw new Error(`waveform working folder ${root} is not a directory of this user`);
  }
}

/** Remove working folders a killed worker left behind in `root`. Never throws. */
async function sweepStaleWork(root: string): Promise<void> {
  try {
    const now = Date.now();
    for (const name of await fs.readdir(root)) {
      if (!name.startsWith(WORK_PREFIX)) continue;
      const dir = path.join(root, name);
      const st = await fs.lstat(dir).catch(() => null);
      if (st?.isDirectory() && now - st.mtimeMs > STALE_WORK_MS) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  } catch {
    // Housekeeping only.
  }
}

/** `work`, or a {@link DecodeLimitError} saying `what` once `ms` have passed. */
async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DecodeLimitError(what)), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Passes bytes through and fails once more than `limit` have gone by. */
function byteCap(limit: bigint): Transform {
  let seen = 0n;
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      seen += BigInt(chunk.length);
      if (seen > limit) done(new DecodeLimitError(`the file is larger than ${limit} bytes`));
      else done(null, chunk);
    },
  });
}

export function createWaveformDeriver(options: WaveformOptions = {}): PlanningDeriver {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxPcmBytes = options.maxPcmBytes ?? DEFAULT_MAX_PCM_BYTES;
  const tempBytes = options.tempBytes ?? tempBudgetBytes();
  // A file larger than the whole allowance could never be copied: it gets no waveform.
  const maxSource = tempBytes < MAX_SOURCE_BYTES ? tempBytes : MAX_SOURCE_BYTES;
  const budget = new TempBudget(tempBytes);

  return {
    module: 'waveform',
    moduleVersion: '1.0.0',

    appliesTo(input: DeriveInput): boolean {
      if (input.mediatype !== 'audio') return false;
      if (!isSoundFile(input.filename)) return false;
      return input.size > 0n && input.size <= maxSource;
    },

    outputNames(input: DeriveInput): readonly string[] {
      return [waveformNameFor(input.filename)];
    },

    async run(input: DeriveInput, ctx: DeriveContext): Promise<DerivedOutput[]> {
      const ffmpegPath = options.ffmpegPath ?? process.env.IA_FFMPEG_PATH ?? 'ffmpeg';
      const workRoot =
        options.workRoot ?? (process.env.IA_WAVEFORM_TMPDIR?.trim() || path.join(os.tmpdir(), WORK_PARENT));
      const started = Date.now();
      const tooSlow = `reading the file took longer than ${Math.round(timeoutMs / 1000)} s`;
      await ensureWorkRoot(workRoot);
      await sweepStaleWork(workRoot);

      // The upload is copied to a file of our own naming in a folder only this process can read:
      // ffmpeg needs to seek (an M4A keeps its index at the end), and nothing of the upload's own
      // name ever reaches a command line.
      // Room on disk first, shared with the jobs running beside this one (see TempBudget).
      const giveBack = await budget.take(input.size, timeoutMs);
      const dir = await fs.mkdtemp(path.join(workRoot, WORK_PREFIX)).catch((err: unknown) => {
        giveBack();
        throw err;
      });
      try {
        const file = path.join(dir, 'input');
        // One time limit over opening, copying and decoding. A store that never answers the open
        // is given up on; should it answer later, the stream is closed.
        const open = (ctx as Partial<StreamingDeriveContext>).openOriginal;
        const opening: Promise<Readable> = open
          ? open.call(ctx)
          : ctx.readOriginal().then((bytes) => Readable.from([bytes]));
        const source = await within(opening, timeoutMs, tooSlow).catch((err: unknown) => {
          opening.then((late) => late.destroy()).catch(() => undefined);
          throw err;
        });
        await pipeline(source, byteCap(maxSource), createWriteStream(file, { flags: 'wx', mode: 0o600 }), {
          signal: AbortSignal.timeout(Math.max(1, timeoutMs - (Date.now() - started))),
        }).catch((err: unknown) => {
          if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
            throw new DecodeLimitError(tooSlow);
          }
          throw err;
        });

        const remaining = timeoutMs - (Date.now() - started);
        if (remaining <= 0) throw new DecodeLimitError('no time left to decode the file');
        const acc = new WaveformAccumulator();
        await decodeToPcm(file, (chunk) => acc.push(chunk), {
          ffmpegPath,
          timeoutMs: remaining,
          maxOutputBytes: maxPcmBytes,
        });
        if (acc.samples === 0) throw new Error('ffmpeg found no sound in the file');
        const bytes = await acc.toPng();
        ctx.log?.('waveform derived', {
          identifier: input.identifier,
          filename: input.filename,
          samples: acc.samples,
          bytes: bytes.length,
          ms: Date.now() - started,
        });
        // `refresh`: redrawn when this same file is replaced with new bytes; never taking the place
        // of a picture that came from anywhere else.
        const out: RefreshableOutput = {
          filename: waveformNameFor(input.filename),
          bytes,
          format: 'PNG',
          refresh: true,
        };
        return [out];
      } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
        giveBack();
      }
    },
  };
}

export const waveformDeriver: PlanningDeriver = createWaveformDeriver();
