import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { LocalFsBlobStore } from '../storage/blobStore.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { fetchIaMetadata, planImport, runImport, type RunImportOptions } from './iaImport.js';
import { holdPartial, partialPath, sweepPartials } from './partialDownloads.js';

/**
 * A file that was cut off carries on from where it stopped (partialDownloads.ts). A FAKE
 * archive.org throughout: nothing is asked of the real one.
 */
const hex = (algo: string, b: Buffer): string => createHash(algo).update(b).digest('hex');
const noSleep = async (): Promise<void> => undefined;

const roots: string[] = [];
afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});
async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-partial-'));
  roots.push(dir);
  return dir;
}

type Answer = (range: string | null, attempt: number) => Response;

/** One item with one file `f.bin`; `answer` decides what each download request gets. */
async function setup(bytes: Buffer, answer: Answer, opts: { size?: boolean } = {}) {
  const ranges: Array<string | null> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    if (url.pathname === '/metadata/thing') {
      const file = {
        name: 'f.bin',
        source: 'original',
        ...(opts.size === false ? {} : { size: String(bytes.length) }),
        md5: hex('md5', bytes),
        sha1: hex('sha1', bytes),
      };
      return new Response(JSON.stringify({ metadata: { identifier: 'thing', mediatype: 'data', title: 'T' }, files: [file], files_count: 1 }));
    }
    const range = (init?.headers as Record<string, string> | undefined)?.range ?? null;
    ranges.push(range);
    return answer(range, ranges.length);
  }) as unknown as typeof fetch;
  const dir = await tempDir();
  const partialDir = path.join(dir, 'parts');
  const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(dir) };
  const plan = planImport(await fetchIaMetadata('thing', { fetchImpl }));
  const part = partialPath(partialDir, 'thing', plan.files[0]!);
  const seed = async (b: Buffer): Promise<void> => {
    await fs.mkdir(partialDir, { recursive: true });
    await fs.writeFile(part, b);
  };
  const run = (more: RunImportOptions = {}) =>
    runImport(plan, deps, { fetchImpl, sleep: noSleep, maxRetries: 1, partialDir, ...more });
  const stored = async (): Promise<Buffer | null> => {
    const rev = (await deps.repo.getItem('thing'))?.files.get('f.bin')?.currentRevision;
    if (!rev) return null;
    const chunks: Buffer[] = [];
    for await (const c of await deps.blobStore.get(rev.sha256)) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  };
  const partBytes = async (): Promise<number | null> => (await fs.stat(part).catch(() => null))?.size ?? null;
  return { ranges, run, seed, stored, part, partBytes, partialDir, deps };
}

const rest = (bytes: Buffer, from: number): Response =>
  new Response(bytes.subarray(from), {
    status: 206,
    headers: { 'content-range': `bytes ${from}-${bytes.length - 1}/${bytes.length}` },
  });
const fromOf = (range: string | null): number => Number(/^bytes=(\d+)-$/.exec(range ?? '')?.[1] ?? 0);

/** A body that sends `first` and then breaks, like a connection that is cut. */
function cutAfter(first: Buffer): Response {
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(first);
        return;
      }
      await new Promise((r) => setTimeout(r, 30)); // (the first part has been read by then)
      controller.error(new Error('connection reset'));
    },
  });
  return new Response(body);
}

describe('a download that was cut off carries on', () => {
  const bytes = Buffer.from('0123456789'.repeat(500)); // 5,000 bytes

  it('asks only for the rest and stores the whole, right file', async () => {
    const t = await setup(bytes, (range) => rest(bytes, fromOf(range)));
    await t.seed(bytes.subarray(0, 1234));
    const resumedWith: number[] = [];
    let counted = 0;
    const result = await t.run({ onResumed: (n) => resumedWith.push(n), onBytes: (d) => (counted += d) });
    expect(result.files[0]!.status).toBe('imported');
    expect(t.ranges).toEqual(['bytes=1234-']);
    expect((await t.stored())!.equals(bytes)).toBe(true);
    expect(resumedWith).toEqual([1234]); // what was here counts as received
    expect(counted).toBe(0); // …and all of it is handed back when the file ends
    expect(await t.partBytes()).toBeNull();
  });

  it('a first try keeps what arrived when it is cut, and the next try goes on from there', async () => {
    const t = await setup(bytes, (range, attempt) =>
      attempt === 1 ? cutAfter(bytes.subarray(0, 2000)) : rest(bytes, fromOf(range)),
    );
    const first = await t.run();
    expect(first.files[0]!.status).toBe('errored');
    expect(await t.partBytes()).toBe(2000);
    const second = await t.run();
    expect(second.files[0]!.status).toBe('imported');
    expect(t.ranges).toEqual([null, 'bytes=2000-']);
    expect((await t.stored())!.equals(bytes)).toBe(true);
  });

  it('a server that sends the whole file anyway is taken at its word, once', async () => {
    const t = await setup(bytes, () => new Response(bytes));
    await t.seed(bytes.subarray(0, 700));
    expect((await t.run()).files[0]!.status).toBe('imported');
    expect(t.ranges).toEqual(['bytes=700-']);
    expect((await t.stored())!.equals(bytes)).toBe(true); // not 700 bytes too long
  });

  it('an answer that does not start where the part ends starts the file over', async () => {
    const t = await setup(bytes, (range) => (range ? rest(bytes, 0) : new Response(bytes)));
    await t.seed(bytes.subarray(0, 700));
    expect((await t.run()).files[0]!.status).toBe('imported');
    expect(t.ranges).toEqual(['bytes=700-', null]);
    expect((await t.stored())!.equals(bytes)).toBe(true);
  });

  it('"nothing at that position" (416) starts the file over as well', async () => {
    const t = await setup(bytes, (range) => (range ? new Response('', { status: 416 }) : new Response(bytes)));
    await t.seed(bytes.subarray(0, 700));
    expect((await t.run()).files[0]!.status).toBe('imported');
    expect(t.ranges).toEqual(['bytes=700-', null]);
  });

  it('a part that is already the whole file is stored without asking again', async () => {
    const t = await setup(bytes, () => new Response('never', { status: 500 }));
    await t.seed(bytes);
    expect((await t.run()).files[0]!.status).toBe('imported');
    expect(t.ranges).toEqual([]);
    expect((await t.stored())!.equals(bytes)).toBe(true);
  });

  it('a part with the wrong bytes is thrown away, so the next try is clean', async () => {
    const t = await setup(bytes, (range) => (range ? rest(bytes, fromOf(range)) : new Response(bytes)));
    await t.seed(Buffer.alloc(1000, 'x'));
    const first = await t.run();
    expect(first.files[0]!.status).toBe('rejected');
    expect(await t.partBytes()).toBeNull();
    expect(await t.stored()).toBeNull();
    expect((await t.run()).files[0]!.status).toBe('imported');
    expect(t.ranges).toEqual(['bytes=1000-', null]);
  });

  it('the size limit counts the part and what is added to it', async () => {
    const t = await setup(bytes, (range) => rest(bytes, fromOf(range)), { size: false });
    await t.seed(bytes.subarray(0, 3000));
    const result = await t.run({ maxBytesPerFile: 4000 });
    expect(result.files[0]!.status).toBe('skipped-too-large');
    expect(await t.partBytes()).toBeNull();
    expect(await t.stored()).toBeNull();
  });

  it('a stop that is already there when the answer comes ends the try quietly and keeps the part', async () => {
    const stop = new AbortController();
    const t = await setup(bytes, (range) => {
      stop.abort();
      return rest(bytes, fromOf(range));
    });
    await t.seed(bytes.subarray(0, 700));
    const result = await t.run({ signal: stop.signal });
    expect(result.files[0]!.status).toBe('errored');
    expect(await t.partBytes()).toBe(700);
  });

  it('a stop that arrives while the part is being opened does the same', async () => {
    const stop = new AbortController();
    const t = await setup(bytes, (range) => {
      setImmediate(() => stop.abort());
      queueMicrotask(() => queueMicrotask(() => stop.abort()));
      return rest(bytes, fromOf(range));
    });
    await t.seed(bytes.subarray(0, 700));
    const result = await t.run({ signal: stop.signal });
    expect(result.files[0]!.status).toBe('errored');
    expect(await t.partBytes()).toBeGreaterThanOrEqual(700);
    await new Promise((r) => setTimeout(r, 20)); // (an error nobody listened for would surface here)
  });

  it('a file that cannot fit in what the account has left is not downloaded, and its part goes', async () => {
    const t = await setup(bytes, () => new Response(bytes));
    await t.seed(bytes.subarray(0, 700));
    t.deps.repo.getUserStorage = async () => ({ committedBytes: 9000n, reservedBytes: 0n });
    const result = await t.run({ quota: { userId: 'u1', cap: 10_000 } });
    expect(result.files[0]).toMatchObject({ status: 'errored' });
    expect(result.files[0]!.reason).toMatch(/quota|storage/i);
    expect(t.ranges).toEqual([]);
    expect(await t.partBytes()).toBeNull();
  });

  it('without a place to keep parts every try starts at the first byte', async () => {
    const t = await setup(bytes, () => new Response(bytes));
    await t.seed(bytes.subarray(0, 700));
    const result = await t.run({ partialDir: undefined as never });
    expect(result.files[0]!.status).toBe('imported');
    expect(t.ranges).toEqual([null]);
    expect(await t.partBytes()).toBe(700); // not looked at
  });
});

describe('parts nobody came back for', () => {
  it('are removed after a week; fresh ones, ones in use and other files are left alone', async () => {
    const dir = await tempDir();
    const now = Date.now();
    const old = new Date(now - 8 * 24 * 3_600_000);
    const mk = async (name: string, when?: Date): Promise<string> => {
      const p = path.join(dir, name);
      await fs.writeFile(p, 'x');
      if (when) await fs.utimes(p, when, when);
      return p;
    };
    await mk('old.part', old);
    await mk('fresh.part');
    const busy = await mk('busy.part', old);
    await mk('other.bin', old);
    const release = holdPartial(busy);
    expect(await sweepPartials(dir)).toBe(1);
    expect((await fs.readdir(dir)).sort()).toEqual(['busy.part', 'fresh.part', 'other.bin']);
    release();
    expect(await sweepPartials(dir)).toBe(1);
    expect(await sweepPartials(path.join(dir, 'missing'))).toBe(0);
  });
});
