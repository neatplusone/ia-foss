import { spawn, spawnSync } from 'node:child_process';

/**
 * Decoding sound with ffmpeg, as a child process, for files people uploaded.
 *
 * The file is untrusted, so everything about the call is fixed here and nothing in it comes from
 * the upload: no shell, a fixed argument list, the input named by a path this process chose. ffmpeg
 * is told to open local files only (no network, no other protocol), to accept only the plain sound
 * containers and codecs listed below (so a file cannot be read as a playlist or script that names
 * other files), and to write raw samples to its standard output, which the caller folds as they
 * arrive. Time, output size and the size of any one allocation are capped; over a cap the process
 * is killed. Where the `prlimit` tool exists (any Linux, the production image included) the kernel
 * also holds the process to a memory ceiling and a CPU-time ceiling and forbids it to write files
 * at all, whatever a crafted file makes the decoder do.
 */

/** Containers accepted, by ffmpeg demuxer name (`mov` is MP4/M4A, `asf` is WMA). */
export const SOUND_DEMUXERS = ['mp3', 'flac', 'wav', 'ogg', 'mov', 'aac', 'asf'] as const;

/** Decoders accepted, by ffmpeg decoder name. */
export const SOUND_DECODERS = [
  'mp3',
  'mp3float',
  'mp2',
  'mp2float',
  'flac',
  'vorbis',
  'opus',
  'aac',
  'alac',
  'wmav1',
  'wmav2',
  'wmapro',
  'wmalossless',
  'pcm_u8',
  'pcm_s16le',
  'pcm_s24le',
  'pcm_s32le',
  'pcm_f32le',
  'pcm_f64le',
  'pcm_s16be',
  'pcm_s24be',
  'pcm_alaw',
  'pcm_mulaw',
  'adpcm_ms',
  'adpcm_ima_wav',
] as const;

/** Largest single allocation ffmpeg may make while reading a file. */
const MAX_ALLOC_BYTES = 256 * 1024 * 1024;

/** Kernel limits put on the ffmpeg process through `prlimit`: address space, and no file larger
 *  than 0 bytes (it only ever writes to its output pipe), no core dump, few open files. */
const MAX_ADDRESS_SPACE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_OPEN_FILES = 64;

let prlimitFound: boolean | undefined;
/** Whether the `prlimit` tool (util-linux) can be run. Looked up once. */
function hasPrlimit(): boolean {
  if (prlimitFound === undefined) {
    const probe = spawnSync('prlimit', ['--version'], { stdio: 'ignore', timeout: 5000 });
    prlimitFound = probe.error === undefined && probe.status === 0;
  }
  return prlimitFound;
}

/** The command that runs ffmpeg under kernel limits, or ffmpeg itself where `prlimit` is absent. */
export function limitedCommand(ffmpegPath: string, args: string[], cpuSeconds: number): [string, string[]] {
  if (!hasPrlimit()) return [ffmpegPath, args];
  return [
    'prlimit',
    [
      `--as=${MAX_ADDRESS_SPACE_BYTES}`,
      `--cpu=${cpuSeconds}`,
      '--fsize=0',
      '--core=0',
      `--nofile=${MAX_OPEN_FILES}`,
      '--',
      ffmpegPath,
      ...args,
    ],
  ];
}

/** How much of ffmpeg's error output is kept for the failure message. */
const STDERR_KEEP = 4096;

/** ffmpeg is not installed where this process looks for it. */
export class FfmpegMissingError extends Error {
  constructor(path: string) {
    super(`ffmpeg not found (${path})`);
    this.name = 'FfmpegMissingError';
  }
}

/**
 * A file ran into a cap (time, output size). Trying again gives the same result, so the error
 * carries the name BullMQ reads as "do not retry this job" (`err.name == 'UnrecoverableError'`).
 */
export class DecodeLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnrecoverableError';
  }
}

export interface DecodeOptions {
  /** The ffmpeg binary: a name looked up on PATH, or a path. */
  ffmpegPath: string;
  /** Wall-clock limit; the process is killed when it passes. */
  timeoutMs: number;
  /** Most bytes of decoded sound accepted; the process is killed beyond it. */
  maxOutputBytes: number;
}

/** The fixed argument list for decoding the file at `inputPath` (a path this process chose). */
export function decodeArgs(inputPath: string): string[] {
  return [
    '-nostdin',
    '-hide_banner',
    '-nostats',
    '-loglevel', 'error',
    '-max_alloc', String(MAX_ALLOC_BYTES),
    // Input: local files only, sound containers and codecs only, one decoding thread.
    '-protocol_whitelist', 'file',
    '-format_whitelist', SOUND_DEMUXERS.join(','),
    '-codec_whitelist', SOUND_DECODERS.join(','),
    '-threads', '1',
    '-i', `file:${inputPath}`,
    // Output: the first sound stream only (no cover picture, subtitles or data), as two channels
    // (mono doubled, surround mixed down; NOT mixed to one, which cancels sound that differs
    // between left and right), raw signed 16-bit samples at the file's own rate.
    '-map', '0:a:0',
    '-vn', '-sn', '-dn',
    '-ac', '2',
    '-c:a', 'pcm_s16le',
    '-f', 's16le',
    'pipe:1',
  ];
}

/**
 * Decode the sound file at `inputPath` to stereo signed 16-bit little-endian samples, handed to
 * `onChunk` as they come (chunks can end mid-sample). Resolves with the number of bytes decoded.
 * Rejects when ffmpeg is missing ({@link FfmpegMissingError}), a cap is hit
 * ({@link DecodeLimitError}), or ffmpeg cannot decode the file.
 */
export function decodeToPcm(
  inputPath: string,
  onChunk: (chunk: Buffer) => void,
  opts: DecodeOptions,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    // CPU seconds: the wall-clock limit plus a margin, so the timer below normally fires first.
    const [command, args] = limitedCommand(opts.ffmpegPath, decodeArgs(inputPath), Math.ceil(opts.timeoutMs / 1000) + 10);
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      // Nothing of this process's environment (database address, secrets) reaches ffmpeg.
      env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin' },
      windowsHide: true,
    });

    let bytes = 0;
    let stderr = '';
    let failure: Error | undefined;
    let settled = false;

    const stop = (err: Error): void => {
      if (!failure) failure = err;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(
      () => stop(new DecodeLimitError(`decoding took longer than ${Math.round(opts.timeoutMs / 1000)} s`)),
      opts.timeoutMs,
    );
    const finish = (err: Error | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(bytes);
    };

    child.on('error', (err: NodeJS.ErrnoException) => {
      finish(err.code === 'ENOENT' ? new FfmpegMissingError(opts.ffmpegPath) : (failure ?? err));
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure) return;
      bytes += chunk.length;
      if (bytes > opts.maxOutputBytes) {
        stop(new DecodeLimitError(`decoded sound is larger than ${opts.maxOutputBytes} bytes`));
        return;
      }
      try {
        onChunk(chunk);
      } catch (err) {
        stop(err instanceof Error ? err : new Error(String(err)));
      }
    });
    // Always drained, so a file that makes ffmpeg complain at length cannot stall it; only the
    // first few KB are kept.
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < STDERR_KEEP) stderr += chunk.toString('utf8').slice(0, STDERR_KEEP - stderr.length);
    });
    child.stdout.on('error', () => undefined);
    child.stderr.on('error', () => undefined);

    child.on('close', (code, signal) => {
      if (failure) return finish(failure);
      if (code === 0) return finish(undefined);
      // `prlimit` exits 127 when the program it was to run does not exist.
      if (code === 127 && command !== opts.ffmpegPath) return finish(new FfmpegMissingError(opts.ffmpegPath));
      const said = stderr.replace(/\s+/g, ' ').trim().slice(0, 300);
      finish(new Error(`ffmpeg could not decode the file (${signal ?? `exit ${code}`})${said ? `: ${said}` : ''}`));
    });
  });
}
