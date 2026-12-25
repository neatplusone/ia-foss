import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@ia-foss/db';
import { LocalFsBlobStore } from '../storage/blobStore.js';
import { PrismaItemRepository } from '../repo/prisma.js';
import { eligibleWarcs, WebSourceRunner } from './webSources.js';

/**
 * WARC files in items, shown in the web archive (CONTRACT §11.1): which files may be shown, and
 * what the web archive is told, against the real items database and a FAKE web archive.
 *
 *   ITEMS_TEST_DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items_test" \
 *     pnpm exec vitest run src/web/webSources.db.test.ts
 */

const TEST_DB_URL = process.env.ITEMS_TEST_DATABASE_URL;
if (TEST_DB_URL && !new URL(TEST_DB_URL).pathname.replace(/^\//, '').endsWith('_test')) {
  throw new Error('Refusing to run destructive DB tests: the database name must end in _test.');
}
const describeDb = TEST_DB_URL ? describe : describe.skip;

const hex = (alg: string, b: Buffer) => createHash(alg).update(b).digest('hex');

/** A stand-in web archive: remembers files it was sent and answers syncs like sources.py. */
function fakeWeb() {
  const files = new Map<string, string>(); // source id -> sha256
  const syncs: Array<{ id: string; generation: number; desired: string; visibility: string }> = [];
  const puts: string[] = [];
  const forgetting = new Set<string>(); // like the real one: let go on the next sweep, not at once
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    if (init?.method === 'PUT') {
      const id = decodeURIComponent(u.pathname.split('/')[3]!);
      const chunks: Buffer[] = [];
      for await (const c of Readable.fromWeb(init.body as never)) chunks.push(Buffer.from(c as Buffer));
      const body = Buffer.concat(chunks);
      const sha = (init.headers as Record<string, string>)['x-sha256'];
      if (hex('sha256', body) !== sha) return new Response(JSON.stringify({ error: 'bad bytes' }), { status: 400 });
      files.set(id, sha!);
      puts.push(id);
      return new Response(JSON.stringify({ id, state: 'stored' }), { status: 200 });
    }
    const rows = (JSON.parse(String(init?.body)) as { rows: typeof syncs }).rows;
    syncs.push(...rows);
    return new Response(
      JSON.stringify({
        rows: rows.map((r) => ({
          id: r.id,
          generation: r.generation,
          state:
            r.desired === 'forget'
              ? forgetting.has(r.id) || !files.has(r.id)
                ? 'gone'
                : (forgetting.add(r.id), 'withdrawn')
              : !files.has(r.id)
                ? 'missing'
                : r.desired === 'publish'
                  ? 'published'
                  : 'withdrawn',
          stats: { captures_written: 3 },
        })),
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  return { fetchImpl, files, syncs, puts };
}

describeDb('web sources (items side)', () => {
  let prisma: PrismaClient;
  let repo: PrismaItemRepository;
  let blobStore: LocalFsBlobStore;
  let dir: string;
  const users: string[] = [];

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await prisma.$connect();
    repo = new PrismaItemRepository(prisma);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-websrc-'));
    blobStore = new LocalFsBlobStore(dir);
  });
  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
    await fs.rm(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE items.item, items.item_file, items.file_revision, items.metadata_field, items.web_source, ' +
        'items.derive_task, items.takedown, items.quota, items.audit_log RESTART IDENTITY CASCADE;',
    );
  });

  async function user(role: 'admin' | 'uploader' | 'viewer', mayImport = false): Promise<string> {
    const u = await prisma.user.create({
      data: { name: 't', email: `t-${randomBytes(6).toString('hex')}@example.test`, role, mayImport },
    });
    users.push(u.id);
    return u.id;
  }

  async function upload(identifier: string, filename: string, by: string | null, opts: { visibility?: 'public' | 'private' } = {}) {
    await repo.ensureItem({ identifier, createIfAbsent: true, visibility: opts.visibility ?? 'public', ...(by ? { createdById: by } : {}) });
    const bytes = Buffer.from(`WARC/1.0 ${filename} ${randomBytes(8).toString('hex')}\r\n`);
    const sealed = await blobStore.put(Readable.from([bytes]));
    return repo.putFileRevision({
      identifier,
      filename,
      sha256: sealed.sha256,
      md5: sealed.md5,
      sha1: sealed.sha1,
      size: BigInt(sealed.size),
      ...(by ? { uploadedById: by } : {}),
    });
  }

  function runner(web: ReturnType<typeof fakeWeb>) {
    return new WebSourceRunner({
      prisma,
      blobStore,
      webBase: 'http://web.test',
      fetchImpl: web.fetchImpl,
      log: { info: () => undefined, warn: () => undefined },
    });
  }

  async function settle(r: WebSourceRunner) {
    await r.pass();
    await r.quiet(); // the file send runs after the pass; wait for it instead of guessing a delay
    await r.pass();
  }

  it('only a trusted sender’s current WARC files in a live item are shown', async () => {
    const admin = await user('admin');
    const importer = await user('uploader', true);
    const plain = await user('uploader');
    await upload('w-admin', 'site.warc.gz', admin);
    await upload('w-importer', 'crawl.WARC', importer);
    await upload('w-plain', 'mine.warc.gz', plain);
    await upload('w-unknown', 'old.warc.gz', null);
    await upload('w-other', 'notes.txt', admin);
    await upload('w-wacz', 'capture.wacz', admin);
    const eligible = [...(await eligibleWarcs(prisma)).values()].map((e) => e.filename).sort();
    expect(eligible).toEqual(['capture.wacz', 'crawl.WARC', 'site.warc.gz']);
  });

  it('sends the file once, then keeps it shown and confirmed', async () => {
    const admin = await user('admin');
    await upload('w-send', 'site.warc.gz', admin);
    const web = fakeWeb();
    const r = runner(web);
    await settle(r);
    expect(web.puts).toHaveLength(1);
    const row = await prisma.webSource.findFirstOrThrow();
    expect(row).toMatchObject({ desired: 'publish', webState: 'published', pages: 3, visibility: 'public', generation: 1, ackGeneration: 1 });
    await r.pass();
    expect(web.puts).toHaveLength(1); // nothing changed: nothing sent again
  });

  it('a lock, a takedown, trust taken away, or a private item take the pages down', async () => {
    const importer = await user('uploader', true);
    await upload('w-change', 'site.warc.gz', importer);
    const web = fakeWeb();
    const r = runner(web);
    await settle(r);
    const item = await prisma.item.findUniqueOrThrow({ where: { identifier: 'w-change' } });

    await prisma.metadataField.create({ data: { itemId: item.id, key: 'locked-file', value: 'site.warc.gz' } });
    await r.pass();
    expect(web.syncs.at(-1)).toMatchObject({ desired: 'withdraw', generation: 2 });
    await prisma.metadataField.deleteMany({ where: { itemId: item.id } });
    await r.pass();
    expect(web.syncs.at(-1)).toMatchObject({ desired: 'publish', generation: 3 });

    await prisma.item.update({ where: { id: item.id }, data: { darkenedAt: new Date() } });
    await r.pass();
    expect(web.syncs.at(-1)).toMatchObject({ desired: 'withdraw' });
    await prisma.item.update({ where: { id: item.id }, data: { darkenedAt: null } });
    await r.pass();
    expect(web.syncs.at(-1)).toMatchObject({ desired: 'publish' });

    await prisma.user.update({ where: { id: importer }, data: { mayImport: false } });
    await r.pass();
    expect(web.syncs.at(-1)).toMatchObject({ desired: 'withdraw' });
    await prisma.user.update({ where: { id: importer }, data: { mayImport: true } });
    await r.pass();

    await prisma.item.update({ where: { id: item.id }, data: { visibility: 'private' } });
    await r.pass();
    expect(web.syncs.at(-1)).toMatchObject({ desired: 'publish', visibility: 'private' });
    await prisma.metadataField.create({ data: { itemId: item.id, key: 'access-restricted-item', value: 'true' } });
    await prisma.item.update({ where: { id: item.id }, data: { visibility: 'public' } });
    await r.pass();
    expect(web.syncs.at(-1)).toMatchObject({ desired: 'publish', visibility: 'private' });
    expect(web.puts).toHaveLength(1);
  });

  it('a replaced or deleted file is forgotten, and its row goes once the web archive let go', async () => {
    const admin = await user('admin');
    await upload('w-replace', 'site.warc.gz', admin);
    const web = fakeWeb();
    const r = runner(web);
    await settle(r);
    const first = await prisma.webSource.findFirstOrThrow();

    // A new version of the file: the old one is forgotten, the new one sent.
    const bytes = Buffer.from('WARC/1.0 second\r\n');
    const sealed = await blobStore.put(Readable.from([bytes]));
    await repo.putFileRevision({
      identifier: 'w-replace', filename: 'site.warc.gz', sha256: sealed.sha256, md5: sealed.md5,
      sha1: sealed.sha1, size: BigInt(sealed.size), uploadedById: admin,
    });
    await settle(r);
    expect(web.syncs.find((s) => s.id === first.id && s.desired === 'forget')).toBeTruthy();
    const rows = await prisma.webSource.findMany();
    expect(rows.map((x) => x.id)).not.toContain(first.id);
    expect(rows).toHaveLength(1);
    expect(web.puts).toHaveLength(2);

    await repo.deleteFile('w-replace', 'site.warc.gz');
    await settle(r);
    expect(await prisma.webSource.count()).toBe(0);
  });

  it('a send that broke off ("receiving", nothing on its way) is sent again', async () => {
    const admin = await user('admin');
    await upload('w-lost', 'site.warc.gz', admin);
    const web = fakeWeb();
    let first = true;
    const lostOnce = (async (url: string | URL, init?: RequestInit) => {
      if (init?.method !== 'PUT' && first) {
        first = false;
        const rows = (JSON.parse(String(init?.body)) as { rows: Array<{ id: string; generation: number }> }).rows;
        return new Response(JSON.stringify({ rows: rows.map((r) => ({ id: r.id, generation: r.generation, state: 'receiving' })) }), { status: 200 });
      }
      return web.fetchImpl(url, init);
    }) as typeof fetch;
    const r = new WebSourceRunner({ prisma, blobStore, webBase: 'http://web.test', fetchImpl: lostOnce, log: { info: () => undefined, warn: () => undefined } });
    await settle(r);
    await settle(r);
    expect(web.puts).toHaveLength(1);
    expect((await prisma.webSource.findFirstOrThrow()).webState).toBe('published');
  });

  it('a file the web archive refused is not sent again and again', async () => {
    const admin = await user('admin');
    await upload('w-refused', 'bad.warc.gz', admin);
    const web = fakeWeb();
    const refusing = (async (url: string | URL, init?: RequestInit) =>
      init?.method === 'PUT'
        ? new Response(JSON.stringify({ error: 'this file is not a WARC' }), { status: 400 })
        : web.fetchImpl(url, init)) as typeof fetch;
    const r = new WebSourceRunner({ prisma, blobStore, webBase: 'http://web.test', fetchImpl: refusing, log: { info: () => undefined, warn: () => undefined } });
    for (let i = 0; i < 5; i++) await settle(r);
    const row = await prisma.webSource.findFirstOrThrow();
    expect(row.webState).toBe('failed');
    expect(row.note).toBe('this file is not a WARC');
    expect(row.sendTries).toBe(1);
    // Confirmed again when its lease is old: still not sent again.
    await prisma.webSource.updateMany({ data: { ackAt: new Date(Date.now() - 10 * 60_000) } });
    await settle(r);
    expect((await prisma.webSource.findFirstOrThrow()).sendTries).toBe(1);
  });

  it('a web archive that kept failing gets the file once it works again', async () => {
    const admin = await user('admin');
    await upload('w-down', 'site.warc.gz', admin);
    const web = fakeWeb();
    let down = true;
    const flaky = (async (url: string | URL, init?: RequestInit) =>
      init?.method === 'PUT' && down
        ? new Response(JSON.stringify({ error: 'busy' }), { status: 503 })
        : web.fetchImpl(url, init)) as typeof fetch;
    const r = new WebSourceRunner({ prisma, blobStore, webBase: 'http://web.test', fetchImpl: flaky, log: { info: () => undefined, warn: () => undefined } });
    for (let i = 0; i < 4; i++) await settle(r);
    expect((await prisma.webSource.findFirstOrThrow()).sendTries).toBe(3);
    down = false;
    await settle(r);
    expect(web.puts).toHaveLength(0); // not before the hour is up
    (r as unknown as { lastTry: Map<string, number> }).lastTry.clear();
    await settle(r);
    expect(web.puts).toHaveLength(1);
    expect((await prisma.webSource.findFirstOrThrow()).webState).toBe('published');
  });

  it('a pass waits while another holds the decision lock, then decides', async () => {
    const admin = await user('admin');
    await upload('w-lock', 'site.warc.gz', admin);
    const r = runner(fakeWeb());
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    let gotLock!: () => void;
    const locked = new Promise<void>((res) => (gotLock = res));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('ia-foss:web-sources'))`;
        gotLock();
        await held;
      },
      { timeout: 10_000 },
    );
    await locked;
    const passing = r.pass();
    await new Promise((res) => setTimeout(res, 300));
    // Still waiting: nothing decided while the other holds the lock.
    expect(await prisma.webSource.count()).toBe(0);
    release();
    await holder;
    await passing;
    expect(await prisma.webSource.count()).toBe(1);
  });

  async function sendSettled(timeoutMs = 3_000) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const row = await prisma.webSource.findFirstOrThrow();
      if (row.webState !== 'receiving' && row.webState !== 'unreached' && row.sendTries > 0) return row;
      if (Date.now() > until) return row;
      await new Promise((res) => setTimeout(res, 25));
    }
  }

  it('a send with no bytes moving is broken off and tried again later', async () => {
    const admin = await user('admin');
    await upload('w-stall', 'site.warc.gz', admin);
    const web = fakeWeb();
    // A web archive that takes the request and then never answers.
    const hanging = (async (url: string | URL, init?: RequestInit) =>
      init?.method === 'PUT'
        ? new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
        : web.fetchImpl(url, init)) as typeof fetch;
    const r = new WebSourceRunner({
      prisma,
      blobStore,
      webBase: 'http://web.test',
      fetchImpl: hanging,
      sendStallMs: 100,
      sendAnswerMs: 100,
      log: { info: () => undefined, warn: () => undefined },
    });
    await r.pass();
    const row = await sendSettled();
    expect(row.webState).toBe('missing');
    expect(row.note).toBe('sending the file to the web archive stopped moving');
    expect(row.sendTries).toBe(1);
    await r.quiet(); // the aborted send's error is handled inside the loop; wait it out
  });

  it('a slow send that keeps moving is not broken off', async () => {
    const admin = await user('admin');
    await upload('w-slow', 'site.warc.gz', admin);
    const web = fakeWeb();
    const real = blobStore;
    // The stored file comes out a byte at a time, 40 ms apart: slower overall than the stall
    // limit, but never still for that long.
    const slowStore = Object.create(real) as LocalFsBlobStore;
    slowStore.get = async (sha256: string) => {
      const chunks: Buffer[] = [];
      for await (const c of await real.get(sha256)) chunks.push(Buffer.from(c as Buffer));
      const bytes = Buffer.concat(chunks);
      return Readable.from(
        (async function* () {
          for (let i = 0; i < bytes.length; i += Math.ceil(bytes.length / 8)) {
            await new Promise((res) => setTimeout(res, 40));
            yield bytes.subarray(i, i + Math.ceil(bytes.length / 8));
          }
        })(),
      );
    };
    const r = new WebSourceRunner({
      prisma,
      blobStore: slowStore,
      webBase: 'http://web.test',
      fetchImpl: web.fetchImpl,
      sendStallMs: 100,
      sendAnswerMs: 1_000,
      log: { info: () => undefined, warn: () => undefined },
    });
    await r.pass();
    const row = await sendSettled();
    expect(web.puts).toHaveLength(1);
    expect(row.webState).toBe('stored');
    expect(row.note).toBeNull();
  });
});
