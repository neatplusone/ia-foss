import { Readable } from 'node:stream';
import { deflateRawSync } from 'node:zlib';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';
import { readZipIndex, ZipError } from '../native/zipIndex.js';

/** `/view_archive/{identifier}/{file.zip}` — list and read inside a stored ZIP (archive.org's
 *  "View Contents"). ZIPs are built by hand here so damaged and hostile archives can be made. */

const env = {
  IA_BASE_URL: 'https://archive.example.org',
  IA_REPLAY_BASE_URL: 'https://replay.example.net',
  IA_DOWNLOAD_BASE_URL: 'https://dl.example.com',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/ia',
  REDIS_URL: 'redis://localhost:6379',
  IA_AUTH_SECRET: 'x'.repeat(32),
  S3_BUCKET: 'ia',
  S3_ACCESS_KEY_ID: 'key',
  S3_SECRET_ACCESS_KEY: 'secret',
};

interface Member {
  name: string;
  body: Buffer;
  deflate?: boolean;
  /** Overrides for hostile archives. */
  flags?: number;
  declaredSize?: number;
  method?: number;
}

function buildZip(members: Member[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const m of members) {
    const name = Buffer.from(m.name, 'utf8');
    const data = m.deflate ? deflateRawSync(m.body) : m.body;
    const method = m.method ?? (m.deflate ? 8 : 0);
    const size = m.declaredSize ?? m.body.length;
    const flags = (m.flags ?? 0) | 0x800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE((12 << 11) | (34 << 5) | 28, 12); // 12:34:56
    central.writeUInt16LE(((2026 - 1980) << 9) | (11 << 5) | 16, 14); // 2026-11-16
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

const roots: string[] = [];
let app: FastifyInstance;
let repo: InMemoryItemRepository;
let store: LocalFsBlobStore;

async function put(identifier: string, filename: string, body: Buffer): Promise<void> {
  const sealed = await store.put(Readable.from(body));
  await repo.putFileRevision({
    identifier,
    filename,
    source: 'original',
    sha256: sealed.sha256,
    md5: sealed.md5,
    sha1: sealed.sha1,
    size: BigInt(sealed.size),
  });
}

const TEXT = Buffer.from('hello from inside the archive\n'.repeat(50));
const GOOD = buildZip([
  { name: 'docs/', body: Buffer.alloc(0) },
  { name: 'docs/readme.txt', body: TEXT, deflate: true },
  { name: 'pic.png', body: Buffer.from('PNGDATA') },
  { name: 'page.html', body: Buffer.from('<script>alert(1)</script>') },
  { name: 'secret.txt', body: Buffer.from('xxxx'), flags: 0x1 },
  { name: 'odd.bin', body: Buffer.from('yyyy'), method: 12 },
]);

beforeEach(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-viewzip-'));
  roots.push(dir);
  store = new LocalFsBlobStore(dir);
  repo = new InMemoryItemRepository();
  app = buildServer(loadConfig(env), {
    blobStore: store,
    repo,
    keypairVerifier: new InMemoryKeypairVerifier(),
  });
  await repo.ensureItem({ identifier: 'pub', mediatype: 'software', visibility: 'public', createIfAbsent: true });
  await put('pub', 'bundle.zip', GOOD);
  await put('pub', 'notes.txt', Buffer.from('plain'));
});

afterAll(async () => {
  await Promise.all(roots.map((r) => fs.rm(r, { recursive: true, force: true })));
});

describe('GET /view_archive — listing', () => {
  it('lists the members with sizes, dates and what can be read', async () => {
    const res = await app.inject({ method: 'GET', url: '/view_archive/pub/bundle.zip' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ identifier: 'pub', archive: 'bundle.zip', total: 6, truncated: false });
    expect(body.entries).toEqual([
      { name: 'docs/', size: 0, modified: '2026-11-16 12:34:56', directory: true, readable: false },
      { name: 'docs/readme.txt', size: TEXT.length, modified: '2026-11-16 12:34:56', directory: false, readable: true },
      { name: 'pic.png', size: 7, modified: '2026-11-16 12:34:56', directory: false, readable: true },
      { name: 'page.html', size: 25, modified: '2026-11-16 12:34:56', directory: false, readable: true },
      { name: 'secret.txt', size: 4, modified: '2026-11-16 12:34:56', directory: false, readable: false },
      { name: 'odd.bin', size: 4, modified: '2026-11-16 12:34:56', directory: false, readable: false },
    ]);
  });

  it('refuses files that are not ZIPs and ZIPs that are damaged', async () => {
    expect((await app.inject({ method: 'GET', url: '/view_archive/pub/notes.txt' })).statusCode).toBe(400);
    await put('pub', 'broken.zip', Buffer.from('this is not a zip archive at all, sorry'));
    expect((await app.inject({ method: 'GET', url: '/view_archive/pub/broken.zip' })).statusCode).toBe(422);
    expect((await app.inject({ method: 'GET', url: '/view_archive/pub/missing.zip' })).statusCode).toBe(404);
  });

  it('applies the download gate: private, sign-in-only and locked archives stay closed', async () => {
    await repo.ensureItem({ identifier: 'priv', mediatype: 'software', visibility: 'private', createIfAbsent: true });
    await put('priv', 'bundle.zip', GOOD);
    expect((await app.inject({ method: 'GET', url: '/view_archive/priv/bundle.zip' })).statusCode).toBe(404);

    await repo.ensureItem({
      identifier: 'walled',
      mediatype: 'software',
      visibility: 'public',
      createIfAbsent: true,
      metadata: { 'access-restricted-item': ['true'] },
    });
    await put('walled', 'bundle.zip', GOOD);
    expect((await app.inject({ method: 'GET', url: '/view_archive/walled/bundle.zip' })).statusCode).toBe(403);
    expect(
      (await app.inject({ method: 'GET', url: '/view_archive/walled/bundle.zip?file=pic.png' })).statusCode,
    ).toBe(403);

    await repo.ensureItem({
      identifier: 'locked',
      mediatype: 'software',
      visibility: 'public',
      createIfAbsent: true,
      metadata: { 'locked-file': ['bundle.zip'] },
    });
    await put('locked', 'bundle.zip', GOOD);
    expect((await app.inject({ method: 'GET', url: '/view_archive/locked/bundle.zip' })).statusCode).toBe(403);
  });
});

describe('GET /view_archive?file= — one member', () => {
  it('streams a deflated and a stored member', async () => {
    const a = await app.inject({ method: 'GET', url: '/view_archive/pub/bundle.zip?file=docs%2Freadme.txt' });
    expect(a.statusCode).toBe(200);
    expect(a.rawPayload.equals(TEXT)).toBe(true);
    expect(a.headers['content-disposition']).toBe('inline; filename="readme.txt"');
    const b = await app.inject({ method: 'GET', url: '/view_archive/pub/bundle.zip?file=pic.png' });
    expect(b.rawPayload.toString()).toBe('PNGDATA');
    expect(b.headers['content-type']).toBe('image/png');
    expect(b.headers['x-content-type-options']).toBe('nosniff');
  });

  it('also answers at archive.org\'s address, /download/{id}/{file.zip}/{member}', async () => {
    const res = await app.inject({ method: 'GET', url: '/download/pub/bundle.zip/docs/readme.txt' });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(TEXT)).toBe(true);
    // The ZIP itself still downloads whole, and a missing member is a 404.
    const zip = await app.inject({ method: 'GET', url: '/download/pub/bundle.zip' });
    expect(zip.rawPayload.equals(GOOD)).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/download/pub/bundle.zip/nope' })).statusCode).toBe(404);
    // The gate on the ZIP applies to that address too.
    await repo.ensureItem({ identifier: 'priv2', mediatype: 'software', visibility: 'private', createIfAbsent: true });
    await put('priv2', 'bundle.zip', GOOD);
    expect((await app.inject({ method: 'GET', url: '/download/priv2/bundle.zip/pic.png' })).statusCode).toBe(404);
  });

  it('answers HEAD with headers only, without opening the member', async () => {
    let ranged = 0;
    const real = store.getRange.bind(store);
    store.getRange = async (...args: Parameters<typeof real>) => {
      ranged += 1;
      return real(...args);
    };
    const res = await app.inject({ method: 'HEAD', url: '/download/pub/bundle.zip/docs/readme.txt' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-length']).toBe(String(TEXT.length));
    expect(res.rawPayload.length).toBe(0);
    // Only the directory was read (the archive tail and the directory itself), never the member.
    expect(ranged).toBeLessThanOrEqual(2);
  });

  it('never serves active content inline', async () => {
    const res = await app.inject({ method: 'GET', url: '/view_archive/pub/bundle.zip?file=page.html' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/^attachment/);
    expect(res.headers['content-security-policy']).toContain('sandbox');
  });

  it('answers clearly for members it cannot read or find', async () => {
    const get = (f: string) => app.inject({ method: 'GET', url: `/view_archive/pub/bundle.zip?file=${f}` });
    expect((await get('secret.txt')).statusCode).toBe(415);
    expect((await get('odd.bin')).statusCode).toBe(415);
    expect((await get('nope.txt')).statusCode).toBe(404);
    expect((await get('docs%2F')).statusCode).toBe(404);
  });

  it('stops a member that inflates past its declared size (zip bomb)', async () => {
    const bomb = buildZip([{ name: 'bomb.txt', body: Buffer.alloc(2_000_000, 0x61), deflate: true, declaredSize: 100 }]);
    await put('pub', 'bomb.zip', bomb);
    const res = await app
      .inject({ method: 'GET', url: '/view_archive/pub/bomb.zip?file=bomb.txt' })
      .catch((err: unknown) => err);
    // The stream is cut: the request errors or an error body arrives — never the inflated data.
    const payload = res instanceof Error ? '' : (res as { rawPayload: Buffer }).rawPayload.toString();
    expect(payload.includes('a'.repeat(101))).toBe(false);
    expect(payload.length).toBeLessThan(1000);
  });
});

describe('openZipEntry — resources', () => {
  it('closes the archive read when the reader goes away, for stored and deflated members', async () => {
    const { openZipEntry } = await import('../native/zipIndex.js');
    const zip = buildZip([
      { name: 'stored.bin', body: Buffer.alloc(300_000, 1) },
      { name: 'packed.bin', body: Buffer.alloc(300_000, 2), deflate: true },
    ]);
    const read = async (s: number, e: number) => zip.subarray(s, e + 1);
    const index = await readZipIndex(read, zip.length);
    for (const entry of index.entries) {
      let source: Readable | undefined;
      const stream = await openZipEntry(entry, zip.length, read, async (s, e) => {
        source = Readable.from([zip.subarray(s, e + 1)]);
        return source;
      });
      stream.destroy();
      await new Promise((r) => setTimeout(r, 20));
      expect(source!.destroyed).toBe(true);
    }
  });

  it('will not read a member padded far beyond its declared size', async () => {
    const zip = buildZip([{ name: 'pad.bin', body: Buffer.alloc(50_000, 0), declaredSize: 0, method: 8 }]);
    const index = await readZipIndex(async (s, e) => zip.subarray(s, e + 1), zip.length);
    expect(index.entries[0]!.readable).toBe(false);
  });
});

describe('readZipIndex — hostile directories', () => {
  const reader = (buf: Buffer) => async (s: number, e: number) => buf.subarray(s, e + 1);

  it('rejects a directory that points outside the file', async () => {
    const zip = Buffer.from(GOOD);
    zip.writeUInt32LE(0x7fffffff, zip.length - 22 + 16);
    await expect(readZipIndex(reader(zip), zip.length)).rejects.toBeInstanceOf(ZipError);
  });

  it('rejects an oversized directory without reading it', async () => {
    const zip = Buffer.concat([Buffer.alloc(40 * 1024 * 1024), GOOD.subarray(GOOD.length - 22)]);
    zip.writeUInt32LE(32 * 1024 * 1024, zip.length - 22 + 12);
    zip.writeUInt32LE(0, zip.length - 22 + 16);
    let largest = 0;
    const read = async (s: number, e: number) => {
      largest = Math.max(largest, e - s + 1);
      return zip.subarray(s, e + 1);
    };
    await expect(readZipIndex(read, zip.length)).rejects.toBeInstanceOf(ZipError);
    expect(largest).toBeLessThan(70_000);
  });

  it('marks a member whose data would start past the end as unreadable', async () => {
    const zip = buildZip([{ name: 'a.txt', body: Buffer.from('abc') }]);
    const cd = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    zip.writeUInt32LE(zip.length + 10, cd + 42);
    const index = await readZipIndex(reader(zip), zip.length);
    expect(index.entries[0]!.readable).toBe(false);
  });
});

// ---- TAR ---------------------------------------------------------------------------------------

interface TarMember {
  name: string;
  body?: Buffer;
  type?: string;
  /** Hostile overrides. */
  declaredSize?: number;
  badChecksum?: boolean;
}

function tarHeader(name: string, size: number, type: string, badChecksum = false): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100, 'latin1');
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 'latin1');
  h.write((1_700_000_000).toString(8).padStart(11, '0') + '\0', 136, 'latin1');
  h.write('        ', 148, 'latin1');
  h.write(type, 156, 'latin1');
  h.write('ustar\0' + '00', 257, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write((badChecksum ? sum + 1 : sum).toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
  return h;
}

function buildTar(members: TarMember[]): Buffer {
  const parts: Buffer[] = [];
  for (const m of members) {
    const body = m.body ?? Buffer.alloc(0);
    parts.push(tarHeader(m.name, m.declaredSize ?? body.length, m.type ?? '0', m.badChecksum));
    parts.push(body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

const LONG = 'deep/' + 'x'.repeat(150) + '/long-name.txt';
const paxRecord = (k: string, v: string): string => {
  let len = Buffer.byteLength(k) + Buffer.byteLength(v) + 3;
  len += String(len + String(len).length).length;
  return `${len} ${k}=${v}\n`;
};
const GOOD_TAR = buildTar([
  { name: './docs/', type: '5' },
  { name: './docs/readme.txt', body: TEXT },
  { name: '././@LongLink', type: 'L', body: Buffer.from(LONG + '\0') },
  { name: 'short', body: Buffer.from('long-named body') },
  { name: 'PaxHeader', type: 'x', body: Buffer.from(paxRecord('path', 'unicode/héllo.txt')) },
  { name: 'x', body: Buffer.from('pax body') },
  { name: 'link', type: '2' },
  { name: 'page.html', body: Buffer.from('<script>alert(1)</script>') },
  { name: 'dup.txt', body: Buffer.from('first') },
  { name: 'dup.txt', body: Buffer.from('second') },
  { name: 'empty.txt', body: Buffer.alloc(0) },
]);

describe('View Contents — TAR archives', () => {
  beforeEach(async () => {
    await put('pub', 'bundle.tar', GOOD_TAR);
  });

  it('lists members, including long and pax names, and marks what can be read', async () => {
    const res = await app.inject({ method: 'GET', url: '/view_archive/pub/bundle.tar' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { truncated: boolean; entries: Array<Record<string, unknown>> };
    expect(body.truncated).toBe(false);
    const by = new Map(body.entries.map((e) => [e.name, e]));
    expect(by.get('docs/')).toMatchObject({ directory: true, readable: false });
    expect(by.get('docs/readme.txt')).toMatchObject({ size: TEXT.length, readable: true, modified: '2023-11-14 22:13:20' });
    expect(by.get(LONG)).toMatchObject({ size: 15, readable: true });
    expect(by.get('unicode/héllo.txt')).toMatchObject({ size: 8, readable: true });
    expect(by.get('link')).toMatchObject({ readable: false });
    expect(by.has('short') || by.has('x') || by.has('PaxHeader')).toBe(false);
  });

  it('streams one member at both addresses, the last of two with the same name', async () => {
    const a = await app.inject({ method: 'GET', url: '/view_archive/pub/bundle.tar?file=docs/readme.txt' });
    expect(a.statusCode).toBe(200);
    expect(a.rawPayload.equals(TEXT)).toBe(true);
    expect(a.headers['content-length']).toBe(String(TEXT.length));
    const b = await app.inject({ method: 'GET', url: `/download/pub/bundle.tar/${encodeURIComponent('unicode/héllo.txt').replace(/%2F/g, '/')}` });
    expect(b.statusCode).toBe(200);
    expect(b.body).toBe('pax body');
    expect((await app.inject({ method: 'GET', url: '/download/pub/bundle.tar/dup.txt' })).body).toBe('second');
    const empty = await app.inject({ method: 'GET', url: '/download/pub/bundle.tar/empty.txt' });
    expect(empty.statusCode).toBe(200);
    expect(empty.body).toBe('');
    const head = await app.inject({ method: 'HEAD', url: '/download/pub/bundle.tar/docs/readme.txt' });
    expect(head.statusCode).toBe(200);
    expect(head.body).toBe('');
  });

  it('never serves active content inline, and answers clearly for what it cannot give', async () => {
    const html = await app.inject({ method: 'GET', url: '/download/pub/bundle.tar/page.html' });
    expect(html.headers['content-disposition']).toMatch(/^attachment/);
    expect(html.headers['content-security-policy']).toContain('sandbox');
    expect((await app.inject({ method: 'GET', url: '/download/pub/bundle.tar/link' })).statusCode).toBe(415);
    expect((await app.inject({ method: 'GET', url: '/download/pub/bundle.tar/nope.txt' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/download/pub/bundle.tar/docs/' })).statusCode).toBe(404);
  });

  it('applies the download gate to a private item', async () => {
    await repo.ensureItem({ identifier: 'priv', mediatype: 'software', visibility: 'private', createIfAbsent: true });
    await put('priv', 'bundle.tar', GOOD_TAR);
    expect((await app.inject({ method: 'GET', url: '/view_archive/priv/bundle.tar' })).statusCode).not.toBe(200);
    expect((await app.inject({ method: 'GET', url: '/download/priv/bundle.tar/docs/readme.txt' })).statusCode).not.toBe(200);
  });

  it('refuses files that are not TARs and never reads past the end of a lying one', async () => {
    await put('pub', 'fake.tar', Buffer.alloc(4096, 0x41));
    expect((await app.inject({ method: 'GET', url: '/view_archive/pub/fake.tar' })).statusCode).toBe(422);
    await put('pub', 'badsum.tar', buildTar([{ name: 'a.txt', body: Buffer.from('a'), badChecksum: true }]));
    expect((await app.inject({ method: 'GET', url: '/view_archive/pub/badsum.tar' })).statusCode).toBe(422);
    // Declares 1 GiB but the archive is a few KiB: listed as unreadable, listing marked cut short.
    await put('pub', 'liar.tar', buildTar([
      { name: 'ok.txt', body: Buffer.from('fine') },
      { name: 'huge.bin', body: Buffer.from('tiny'), declaredSize: 1024 ** 3 },
    ]));
    const res = await app.inject({ method: 'GET', url: '/view_archive/pub/liar.tar' });
    const body = res.json() as { truncated: boolean; entries: Array<{ name: string; readable: boolean }> };
    expect(body.truncated).toBe(true);
    expect(body.entries.find((e) => e.name === 'huge.bin')?.readable).toBe(false);
    expect((await app.inject({ method: 'GET', url: '/download/pub/liar.tar/huge.bin' })).statusCode).toBe(415);
    expect((await app.inject({ method: 'GET', url: '/download/pub/liar.tar/ok.txt' })).body).toBe('fine');
  });

  it('bounds name text, refuses absurd names, and never serves sparse members as plain bytes', async () => {
    const { readTarIndex, MAX_NAMES_TOTAL } = await import('../native/tarIndex.js');
    const reader = (buf: Buffer) => async (start: number, end: number) => buf.subarray(start, end + 1);
    const many = buildTar(
      Array.from({ length: 1200 }, (_, i) => [
        { name: 'L', type: 'L', body: Buffer.from(`${i}/`.padEnd(4000, 'n') + '\0') },
        { name: 's', body: Buffer.alloc(0) },
      ]).flat(),
    );
    const index = await readTarIndex(reader(many), many.length);
    expect(index.truncated).toBe(true);
    expect(index.entries.reduce((n, e) => n + e.name.length, 0)).toBeLessThanOrEqual(MAX_NAMES_TOTAL);

    const absurd = buildTar([
      { name: 'L', type: 'L', body: Buffer.from('z'.repeat(60_000) + '\0') },
      { name: 's', body: Buffer.alloc(0) },
    ]);
    await expect(readTarIndex(reader(absurd), absurd.length)).rejects.toThrow(/damaged/);

    await put('pub', 'sparse.tar', buildTar([
      { name: 'PaxHeader', type: 'x', body: Buffer.from(paxRecord('GNU.sparse.major', '1') + paxRecord('GNU.sparse.minor', '0')) },
      { name: 'sparse.bin', body: Buffer.from('1\n0\n4\n') },
    ]));
    expect((await app.inject({ method: 'GET', url: '/download/pub/sparse.tar/sparse.bin' })).statusCode).toBe(415);
  });

  it('stops walking a huge archive after a bounded number of reads', async () => {
    const { readTarIndex, MAX_TAR_READS } = await import('../native/tarIndex.js');
    // Every member is larger than the read window, so each header costs one read.
    const header = tarHeader('big.bin', 1024 * 1024, '0');
    let reads = 0;
    const read = async (start: number, end: number): Promise<Buffer> => {
      reads += 1;
      const out = Buffer.alloc(end - start + 1);
      if (start % (1024 * 1024 + 512) === 0) header.copy(out, 0);
      return out;
    };
    const index = await readTarIndex(read, (1024 * 1024 + 512) * 10_000);
    expect(index.truncated).toBe(true);
    expect(reads).toBeLessThanOrEqual(MAX_TAR_READS);
    expect(reads * 256 * 1024).toBeLessThanOrEqual(64 * 1024 * 1024 + 256 * 1024);
    expect(index.entries.length).toBe(reads);
  });
});
