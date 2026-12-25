import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@ia-foss/db';
import { INTERNAL_CALL_HEADER, internalCallBinding, loadConfig, signInternalCall } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../server.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';
import { PrismaItemRepository } from '../repo/prisma.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import {
  GAVE_UP_NOTE, ItemImportRunner, MAX_RESUMES, readResumed, resumedNote, type ImportRunnerDeps,
} from '../import/itemImportJobs.js';
import { RunnerLock, UNANSWERED_BEFORE_LOST } from '../import/runnerLock.js';
import { partialPath } from '../import/partialDownloads.js';

/**
 * Importing archive.org items for the web app, against the TEST database with a FAKE archive.org
 * (nothing is ever requested from the real one). Gated on ITEMS_TEST_DATABASE_URL like the other
 * `*.db.test.ts` suites.
 */
const TEST_DB_URL = process.env.ITEMS_TEST_DATABASE_URL;
if (TEST_DB_URL) {
  const name = new URL(TEST_DB_URL).pathname.replace(/^\//, '').replace(/\?.*$/, '');
  if (!name.endsWith('_test')) throw new Error(`Refusing to run destructive DB tests against "${name}".`);
}
const describeDb = TEST_DB_URL ? describe : describe.skip;

const SECRET = 'k'.repeat(40);
const env = {
  IA_BASE_URL: 'https://archive.example.org',
  IA_REPLAY_BASE_URL: 'https://replay.example.net',
  IA_DOWNLOAD_BASE_URL: 'https://dl.example.com',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/ia',
  REDIS_URL: 'redis://localhost:6379',
  IA_AUTH_SECRET: SECRET,
  S3_BUCKET: 'ia',
  S3_ACCESS_KEY_ID: 'key',
  S3_SECRET_ACCESS_KEY: 'secret',
};
const hex = (alg: string, b: Buffer) => createHash(alg).update(b).digest('hex');

/** A fake archive.org with items `{name: {file: bytes}}`; unknown items answer as archive.org does. */
function fakeArchive(items: Record<string, Record<string, Buffer>>): typeof fetch {
  return (async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const meta = /^\/metadata\/(.+)$/.exec(url.pathname);
    if (meta) {
      const id = decodeURIComponent(meta[1]!);
      const files = items[id];
      if (!files) return new Response('{}', { headers: { 'content-type': 'application/json' } });
      return new Response(
        JSON.stringify({
          metadata: { identifier: id, mediatype: 'texts', title: `Title of ${id}`, uploader: 'someone@example.org' },
          files: Object.entries(files).map(([name, b]) => ({
            name,
            source: name.endsWith('.xml') ? 'derivative' : 'original',
            size: String(b.length),
            md5: hex('md5', b),
            sha1: hex('sha1', b),
          })),
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    }
    const dl = /^\/download\/([^/]+)\/(.+)$/.exec(url.pathname);
    const bytes = dl ? items[decodeURIComponent(dl[1]!)]?.[decodeURIComponent(dl[2]!)] : undefined;
    return bytes ? new Response(bytes) : new Response('nf', { status: 404 });
  }) as unknown as typeof fetch;
}

describeDb('importing archive.org items for the web app', () => {
  let prisma: PrismaClient;
  let app: FastifyInstance;
  let runner: ItemImportRunner;
  let store: LocalFsBlobStore;
  let alice: string;
  let bob: string;
  const roots: string[] = [];

  const call = (method: 'GET' | 'POST', url: string, body?: unknown, signed = true) =>
    app.inject({
      method,
      url,
      headers: {
        ...(signed
          ? {
              [INTERNAL_CALL_HEADER]: signInternalCall(
                'import-items', SECRET, Date.now(), internalCallBinding(method, url, body),
              ),
            }
          : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });

  async function start(
    maxStorageBytesPerUser = 0,
    maxUploadBytes = 0,
    wrap: (inner: typeof fetch) => typeof fetch = (inner) => inner,
    more: Partial<ImportRunnerDeps> = {},
  ) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-importjobs-'));
    roots.push(dir);
    // A "next start" of the same service keeps its files: pass `{ blobStore: store }`.
    const blobStore = (more.blobStore as LocalFsBlobStore | undefined) ?? new LocalFsBlobStore(dir);
    store = blobStore;
    const repo = new PrismaItemRepository(prisma);
    const fetchImpl = wrap(fakeArchive({
      'old-book': { 'book.txt': Buffer.from('the text of the book\n'), 'book_meta.xml': Buffer.from('<x/>\n') },
      'big-thing': { 'a.bin': Buffer.alloc(4000, 1), 'b.bin': Buffer.alloc(4000, 2) },
    }));
    const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
    runner = new ItemImportRunner({
      prisma, repo, blobStore, maxUploadBytes, maxStorageBytesPerUser, log: silent, fetchImpl,
      sleep: async () => undefined, patienceMs: 60_000, ...more,
    });
    app = buildServer(loadConfig(env), {
      blobStore,
      repo,
      keypairVerifier: new InMemoryKeypairVerifier(),
      importJobs: { prisma, runner, fetchImpl },
    });
    // The route "kicks" the runner; the tests drain it themselves so they can wait for the end.
    runner.kick = () => undefined;
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await prisma.$connect();
  });
  afterAll(async () => {
    await prisma.$disconnect();
    for (const r of roots) await fs.rm(r, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE items.item, items.item_file, items.file_revision, items.metadata_field, items.derive_task, ' +
        'items.takedown, items.quota, items.audit_log, items.item_import_job, auth."user" RESTART IDENTITY CASCADE;',
    );
    alice = (await prisma.user.create({ data: { name: 'alice', email: 'alice@x.test', role: 'uploader' } })).id;
    bob = (await prisma.user.create({ data: { name: 'bob', email: 'bob@x.test', role: 'uploader' } })).id;
    await start();
  });

  it('answers nothing without the web app\'s signature', async () => {
    for (const [m, u] of [['POST', '/internal/import-items/plan'], ['GET', '/internal/import-items/jobs?userId=x'], ['POST', '/internal/import-items/jobs']] as const) {
      expect((await call(m, u, m === 'POST' ? { identifier: 'old-book', userId: alice } : undefined, false)).statusCode).toBe(404);
    }
    const wrong = await app.inject({
      method: 'POST',
      url: '/internal/import-items/jobs',
      headers: { [INTERNAL_CALL_HEADER]: signInternalCall('import-items', 'z'.repeat(40)), 'content-type': 'application/json' },
      payload: JSON.stringify({ identifier: 'old-book', userId: alice }),
    });
    expect(wrong.statusCode).toBe(404);
    // a real signature for ONE request does not open another (here: the same call with staff:true)
    const mine = { identifier: 'old-book', userId: alice };
    const reused = await app.inject({
      method: 'POST',
      url: '/internal/import-items/jobs',
      headers: {
        [INTERNAL_CALL_HEADER]: signInternalCall(
          'import-items', SECRET, Date.now(), internalCallBinding('POST', '/internal/import-items/jobs', mine),
        ),
        'content-type': 'application/json',
      },
      payload: JSON.stringify({ ...mine, staff: true }),
    });
    expect(reused.statusCode).toBe(404);
    expect(await prisma.itemImportJob.count()).toBe(0);
  });

  it('shows what an import would bring before anything is copied', async () => {
    const res = await call('POST', '/internal/import-items/plan', { identifier: 'old-book' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ identifier: 'old-book', title: 'Title of old-book', files: 2, originals: 1, existing: null });
    expect((await call('POST', '/internal/import-items/plan', { identifier: 'old-book', originalsOnly: true })).json().files).toBe(1);
    expect((await call('POST', '/internal/import-items/plan', { identifier: 'no-such-item-zz' })).statusCode).toBe(404);
    for (const bad of ['', '../etc', 'has space', 'admin', 'internal']) {
      expect((await call('POST', '/internal/import-items/plan', { identifier: bad })).statusCode).toBe(400);
    }
    expect(await prisma.item.count()).toBe(0);
  });

  it('imports an item: it belongs to the person who asked, with the visibility they chose', async () => {
    const made = await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: alice, visibility: 'private' });
    expect(made.statusCode).toBe(201);
    await runner.drain();
    const job = (await call('GET', `/internal/import-items/jobs?userId=${alice}`)).json().jobs[0];
    expect(job).toMatchObject({ status: 'done', filesTotal: 2, filesDone: 2, filesFailed: 0, identifier: 'old-book' });
    const item = await prisma.item.findUnique({ where: { identifier: 'old-book' }, include: { metadata: true } });
    expect(item).toMatchObject({ createdById: alice, visibility: 'private' });
    // archive.org's account details do not come along
    expect(JSON.stringify(item!.metadata)).not.toContain('someone@example.org');
    // bob sees none of alice's imports; staff see all
    expect((await call('GET', `/internal/import-items/jobs?userId=${bob}`)).json().jobs).toHaveLength(0);
    expect((await call('GET', `/internal/import-items/jobs?userId=${bob}&all=1`)).json().jobs).toHaveLength(1);
  });

  it('an administrator can have the import put into several collections; nobody else, and only real collections', async () => {
    await prisma.user.update({ where: { id: alice }, data: { role: 'admin' } });
    await prisma.item.create({ data: { identifier: 'old-things', mediatype: 'collection', state: 'active', visibility: 'public' } });
    const asMember = await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: bob, collection: 'old-things' });
    expect(asMember.statusCode).toBe(400);
    const noSuch = await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: alice, staff: true, collection: 'nowhere' });
    expect(noSuch.statusCode).toBe(400);
    expect(await prisma.itemImportJob.count()).toBe(0);
    await prisma.item.create({ data: { identifier: 'second-shelf', mediatype: 'collection', state: 'active', visibility: 'public' } });
    const oneMissing = await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: alice, staff: true, collections: ['old-things', 'nowhere'] });
    expect(oneMissing.statusCode).toBe(400);
    const made = await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: alice, staff: true, collections: ['old-things', 'second-shelf'] });
    expect(made.statusCode).toBe(201);
    await runner.drain();
    const item = await prisma.item.findUnique({ where: { identifier: 'old-book' }, include: { metadata: true } });
    const collections = item!.metadata.filter((m) => m.key === 'collection').map((m) => m.value);
    expect(collections).toContain('old-things');
    expect(collections).toContain('second-shelf');
  });

  it('will not add to someone else\'s item, unless staff; importing again keeps owner and visibility', async () => {
    await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: alice, visibility: 'private' });
    await runner.drain();
    const other = await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: bob });
    expect(other.statusCode).toBe(409);
    expect(other.json().error).toMatch(/belongs to someone else/);
    const staff = await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: bob, staff: true, visibility: 'public' });
    expect(staff.statusCode).toBe(201);
    await runner.drain();
    expect(await prisma.item.findUnique({ where: { identifier: 'old-book' } })).toMatchObject({ createdById: alice, visibility: 'private' });
  });

  it('an item created by someone else while the import waited is left alone', async () => {
    await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: alice });
    // before alice's import runs, bob makes an item of that name
    await new PrismaItemRepository(prisma).ensureItem({
      identifier: 'old-book', createdById: bob, visibility: 'private', metadata: { title: ['Bob\'s own'] }, createIfAbsent: true,
    });
    await runner.drain();
    const job = (await call('GET', `/internal/import-items/jobs?userId=${alice}`)).json().jobs[0];
    expect(job.status).toBe('failed');
    expect(job.note).toMatch(/belongs to someone else/);
    const item = await prisma.item.findUnique({ where: { identifier: 'old-book' }, include: { metadata: true, files: true } });
    expect(item).toMatchObject({ createdById: bob, visibility: 'private' });
    expect(item!.files).toHaveLength(0);
    expect(JSON.stringify(item!.metadata)).not.toContain('Title of old-book');
  });

  it('the write itself refuses an item that belongs to someone else', async () => {
    const repo = new PrismaItemRepository(prisma);
    await repo.ensureItem({ identifier: 'old-book', createdById: bob, visibility: 'private', createIfAbsent: true });
    await expect(
      repo.ensureItem({
        identifier: 'old-book', createdById: alice, onlyIfOwnedBy: alice, visibility: 'public',
        metadata: { title: ['Taken over'] }, createIfAbsent: true,
      }),
    ).rejects.toThrow(/another account/);
    const item = await prisma.item.findUnique({ where: { identifier: 'old-book' }, include: { metadata: true } });
    expect(item).toMatchObject({ createdById: bob, visibility: 'private' });
    expect(JSON.stringify(item!.metadata)).not.toContain('Taken over');
    // the owner's own later write still goes through
    await repo.ensureItem({ identifier: 'old-book', onlyIfOwnedBy: bob, metadata: { title: ['Mine'] }, createIfAbsent: true });
  });

  it('a second import joins the queue; the same item twice does not; ten is the most one person may have waiting', async () => {
    const both = await Promise.all([
      call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: alice }),
      call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice }),
    ]);
    expect(both.map((r) => r.statusCode)).toEqual([201, 201]);
    const twice = await Promise.all([
      call('POST', '/internal/import-items/jobs', { identifier: 'third', userId: alice }),
      call('POST', '/internal/import-items/jobs', { identifier: 'third', userId: alice }),
    ]);
    expect(twice.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    for (let n = 4; n <= 10; n += 1) {
      expect((await call('POST', '/internal/import-items/jobs', { identifier: `more-${n}`, userId: alice })).statusCode).toBe(201);
    }
    const full = await call('POST', '/internal/import-items/jobs', { identifier: 'one-too-many', userId: alice });
    expect(full.statusCode).toBe(409);
    expect(full.json().error).toMatch(/already have 10 imports waiting/);
    // someone else, and the people running the archive, are not held up by that
    expect((await call('POST', '/internal/import-items/jobs', { identifier: 'bobs', userId: bob })).statusCode).toBe(201);
    expect((await call('POST', '/internal/import-items/jobs', { identifier: 'staff-one', userId: alice, staff: true })).statusCode).toBe(201);
    expect(await prisma.itemImportJob.count()).toBe(12);
  });

  it('never the same item twice; a waiting one can be stopped by its owner only', async () => {
    expect((await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: alice })).statusCode).toBe(201);
    expect((await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: alice })).json().error).toMatch(/already being imported/);
    expect((await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: bob })).json().error).toMatch(/already being imported/);
    const id = (await call('GET', `/internal/import-items/jobs?userId=${alice}`)).json().jobs[0].id;
    expect((await call('POST', `/internal/import-items/jobs/${id}/cancel`, { userId: bob })).statusCode).toBe(404);
    expect((await call('POST', `/internal/import-items/jobs/${id}/cancel`, { userId: alice })).json().job.status).toBe('canceled');
    await runner.drain();
    expect(await prisma.item.count()).toBe(0);
  });

  it('respects the visibility the archive allows', async () => {
    process.env.IA_ITEM_VISIBILITY = 'private';
    try {
      const refused = await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: alice, visibility: 'public' });
      expect(refused.statusCode).toBe(400);
      await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: alice });
      await runner.drain();
      expect((await prisma.item.findUnique({ where: { identifier: 'old-book' } }))?.visibility).toBe('private');
    } finally {
      delete process.env.IA_ITEM_VISIBILITY;
    }
  });

  it('stops at the account\'s storage limit and says so', async () => {
    await start(5000); // room for one 4000-byte file, not two
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice });
    await runner.drain();
    const job = (await call('GET', `/internal/import-items/jobs?userId=${alice}`)).json().jobs[0];
    expect(job.status).toBe('failed');
    expect(job.filesDone).toBe(1);
    expect(job.note).toMatch(/storage limit/);
  });

  it('rate limited for good: the job ends "incomplete" naming the files; starting again fetches only those', async () => {
    let limited = true;
    const downloads: string[] = [];
    await start(0, 0, (inner) => (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname.startsWith('/download/')) {
        if (limited && url.pathname.endsWith('/b.bin')) return new Response('slow down', { status: 429 });
        downloads.push(url.pathname);
      }
      return inner(input);
    }) as unknown as typeof fetch);
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice });
    await runner.drain();
    const job = (await call('GET', `/internal/import-items/jobs?userId=${alice}`)).json().jobs[0];
    expect(job).toMatchObject({ status: 'incomplete', filesTotal: 2, filesDone: 1, filesFailed: 1 });
    const [summary, ...lines] = (job.note as string).split('\n');
    expect(summary).toMatch(/^1 of 2 files could not be fetched/);
    expect(lines).toEqual(['b.bin: archive.org kept asking to slow down']);
    expect(downloads).toEqual(['/download/big-thing/a.bin']);

    limited = false;
    expect((await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice })).statusCode).toBe(201);
    await runner.drain();
    const again = (await call('GET', `/internal/import-items/jobs?userId=${alice}`)).json().jobs[0];
    expect(again).toMatchObject({ status: 'done', filesTotal: 2, filesDone: 2, filesFailed: 0, note: null });
    expect(downloads).toEqual(['/download/big-thing/a.bin', '/download/big-thing/b.bin']); // a.bin not fetched twice
  });

  it('pictures and the like are asked for only once every file is here, never for an import that stopped part-way', async () => {
    let limited = true;
    const asked: string[] = [];
    const deriveQueue = {
      enqueue: async (j: { identifier: string; filename: string }) => void asked.push(`${j.identifier}/${j.filename}`),
      close: async () => undefined,
    };
    await start(0, 0, (inner) => (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (limited && url.pathname === '/download/big-thing/b.bin') return new Response('slow down', { status: 429 });
      return inner(input);
    }) as unknown as typeof fetch, { deriveQueue });
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice });
    await runner.drain();
    expect((await call('GET', `/internal/import-items/jobs?userId=${alice}`)).json().jobs[0]).toMatchObject({ status: 'incomplete' });
    expect(asked).toEqual([]); // a.bin is here, but the item is not whole

    // Importing it again to its end asks for both: the file copied the first time included.
    limited = false;
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice });
    await runner.drain();
    expect((await call('GET', `/internal/import-items/jobs?userId=${alice}`)).json().jobs[0]).toMatchObject({ status: 'done' });
    expect(asked.sort()).toEqual(['big-thing/a.bin', 'big-thing/b.bin']);

    // Only uploads are worked from: a copy archive.org made is not.
    asked.length = 0;
    await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: alice });
    await runner.drain();
    expect(asked).toEqual(['old-book/book.txt']);
  });

  it('a short rate limit only slows the import down: it still ends done', async () => {
    let refusals = 5;
    await start(0, 0, (inner) => (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname.startsWith('/download/') && refusals-- > 0) {
        return new Response('slow down', { status: 429, headers: { 'retry-after': '1' } });
      }
      return inner(input);
    }) as unknown as typeof fetch);
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice });
    await runner.drain();
    const job = (await call('GET', `/internal/import-items/jobs?userId=${alice}`)).json().jobs[0];
    expect(job).toMatchObject({ status: 'done', filesDone: 2, filesFailed: 0, note: null });
  });

  // --- a restart in the middle of an import ---------------------------------------------------

  /** Record which files are asked for, and optionally do something when one is. */
  const watching = (downloads: string[], on?: (pathname: string) => void | Promise<void>) =>
    (inner: typeof fetch) => (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname.startsWith('/download/')) {
        downloads.push(url.pathname);
        await on?.(url.pathname);
      }
      return inner(input, init);
    }) as unknown as typeof fetch;
  const theJob = async () => (await call('GET', `/internal/import-items/jobs?userId=${alice}`)).json().jobs[0];
  const stagedFiles = async () => {
    const dir = path.join(roots[roots.length - 1]!, 'uploads', 'incoming');
    return (await fs.readdir(dir).catch(() => [])).length;
  };

  it('an import cut off by a restart goes back in the queue by itself and fetches only what is missing', async () => {
    // a.bin is copied, then the service dies while b.bin is arriving: the row is left "running"
    await start(0, 0, (inner) => (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes('/download/big-thing/b.bin') ? new Response('gone', { status: 500 }) : inner(input, init)) as unknown as typeof fetch);
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice });
    await runner.drain();
    const id = (await theJob()).id as string;
    await prisma.itemImportJob.update({ where: { id }, data: { status: 'running', finishedAt: null, note: null } });

    // the next start
    const downloads: string[] = [];
    await start(0, 0, watching(downloads), { blobStore: store });
    expect(await runner.recoverInterrupted()).toBe(true);
    const waiting = await theJob();
    expect(waiting.status).toBe('queued');
    expect(waiting.note).toMatch(/^Carried on after a restart at \d\d:\d\d UTC\.$/);
    // nobody else can slip in an import of the same item meanwhile
    expect((await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: bob })).statusCode).toBe(409);

    await runner.drain();
    expect(await theJob()).toMatchObject({ id, status: 'done', filesTotal: 2, filesDone: 2, filesFailed: 0, note: null });
    expect(downloads).toEqual(['/download/big-thing/b.bin']); // a.bin was here already
    expect((await theJob()).bytesDone).toBe('8000'); // both files count, the one already here too
  });

  it('a job cut off before newer ones were queued runs before them', async () => {
    await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: alice });
    await prisma.itemImportJob.updateMany({ data: { status: 'running' } }); // the service died here
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: bob });
    const downloads: string[] = [];
    await start(0, 0, watching(downloads));
    await runner.recoverInterrupted();
    await runner.drain();
    expect(downloads[0]).toMatch(/^\/download\/old-book\//);
    expect(await prisma.itemImportJob.count({ where: { status: 'done' } })).toBe(2);
  });

  it('a job that keeps being cut off without getting further is not tried for ever', async () => {
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice });
    const id = (await theJob()).id as string;
    const notes: string[] = [];
    for (let n = 1; n <= MAX_RESUMES; n++) {
      await prisma.itemImportJob.update({ where: { id }, data: { status: 'running' } }); // started, then died
      await runner.recoverInterrupted();
      const job = await theJob();
      expect(job.status).toBe('queued');
      expect(readResumed(job.note)?.count).toBe(n);
      notes.push(job.note);
    }
    expect(notes[1]).toMatch(/^Carried on after 2 restarts in a row, the latest at \d\d:\d\d UTC\.$/);
    await prisma.itemImportJob.update({ where: { id }, data: { status: 'running' } });
    await runner.recoverInterrupted();
    expect(await theJob()).toMatchObject({ status: 'failed', note: GAVE_UP_NOTE });
    await runner.drain(); // and it is not picked up again
    expect((await theJob()).status).toBe('failed');
    // the person can start it again
    expect((await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice })).statusCode).toBe(201);
  });

  it('one more file copied starts the count again; the note goes on saying it carried on', async () => {
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice });
    const id = (await theJob()).id as string;
    await prisma.itemImportJob.update({ where: { id }, data: { note: resumedNote(MAX_RESUMES, new Date()) } });
    // b.bin cannot be had this time, so the job is still at work on it when the service dies again
    let seenWhileRunning = '';
    await start(0, 0, (inner) => (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).includes('/download/big-thing/b.bin')) return inner(input, init);
      for (let i = 0; i < 100 && !/Copying again/.test(seenWhileRunning); i++) {
        seenWhileRunning = (await prisma.itemImportJob.findUniqueOrThrow({ where: { id } })).note ?? '';
        await new Promise((r) => setTimeout(r, 10));
      }
      return new Response('gone', { status: 500 });
    }) as unknown as typeof fetch);
    await runner.drain();
    expect(seenWhileRunning).toMatch(/^Carried on after 6 restarts in a row, the latest at \d\d:\d\d UTC\. Copying again\.$/);
    await prisma.itemImportJob.update({ where: { id }, data: { status: 'running', finishedAt: null, note: seenWhileRunning } });
    await runner.recoverInterrupted();
    expect(readResumed((await theJob()).note)?.count).toBe(1); // not 4: it had got further
  });

  it('more of a large file arriving counts as getting further too, when what arrived is kept', async () => {
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice });
    const id = (await theJob()).id as string;
    await prisma.itemImportJob.update({ where: { id }, data: { note: resumedNote(MAX_RESUMES, new Date()) } });
    const partialDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-importparts-'));
    roots.push(partialDir);
    // No file lands this time: half of a.bin arrives and then the connection is cut.
    let seenWhileRunning = '';
    await start(0, 0, () => (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/metadata/')) return fakeArchive({ 'big-thing': { 'a.bin': Buffer.alloc(4000, 1) } })(input, init);
      let sent = false;
      return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(Buffer.alloc(2000, 1));
            return;
          }
          for (let i = 0; i < 100 && !/Copying again/.test(seenWhileRunning); i++) {
            seenWhileRunning = (await prisma.itemImportJob.findUniqueOrThrow({ where: { id } })).note ?? '';
            await new Promise((r) => setTimeout(r, 10));
          }
          controller.error(new Error('connection reset'));
        },
      }));
    }) as unknown as typeof fetch, { partialDir, furtherBytes: 1000 });
    await runner.drain();
    expect(seenWhileRunning).toMatch(/Copying again\.$/);
    expect((await fs.readdir(partialDir)).length).toBe(1); // what arrived is still here
    await prisma.itemImportJob.update({ where: { id }, data: { status: 'running', finishedAt: null, note: seenWhileRunning } });
    await runner.recoverInterrupted();
    expect(readResumed((await theJob()).note)?.count).toBe(1);
  });

  /** big-thing with one file; its download sends half and then does `then` (and is cut). */
  const halfThen = (then: () => Promise<void> | void) => () => (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes('/metadata/')) return fakeArchive({ 'big-thing': { 'a.bin': Buffer.alloc(4000, 1) } })(input, init);
    let sent = false;
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(Buffer.alloc(2000, 1));
          return;
        }
        await new Promise((r) => setTimeout(r, 30));
        await then();
        await new Promise((r) => setTimeout(r, 30));
        try {
          controller.error(new Error('connection reset'));
        } catch { /* already torn down by the stop */ }
      },
    }));
  }) as unknown as typeof fetch;
  const partsDir = async (): Promise<string> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-importparts-'));
    roots.push(dir);
    return dir;
  };

  it('a part that was started over has to grow past where it was before it counts as further', async () => {
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice });
    const id = (await theJob()).id as string;
    await prisma.itemImportJob.update({ where: { id }, data: { note: resumedNote(MAX_RESUMES, new Date()) } });
    const partialDir = await partsDir();
    // 3,000 bytes were here when it was cut off. This server sends the file from its first byte
    // again, and is cut after 2,000: more bytes arrived, but less is kept than before.
    const a = Buffer.alloc(4000, 1);
    const part = partialPath(partialDir, 'big-thing', { name: 'a.bin', size: '4000', md5: hex('md5', a), sha1: hex('sha1', a) });
    await fs.writeFile(part, a.subarray(0, 3000));
    const notes: string[] = [];
    await start(0, 0, halfThen(async () => {
      for (let i = 0; i < 30; i++) {
        notes.push((await prisma.itemImportJob.findUniqueOrThrow({ where: { id } })).note ?? '');
        await new Promise((r) => setTimeout(r, 10));
      }
    }), { partialDir, furtherBytes: 1000 });
    await runner.drain();
    expect((await fs.stat(part)).size).toBe(2000);
    expect(notes.length).toBe(30);
    expect(notes.some((n) => /Copying again/.test(n))).toBe(false); // the count goes on from where it was
  });

  it('stopped by a person: what was half-way is not kept', async () => {
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice });
    const id = (await theJob()).id as string;
    const partialDir = await partsDir();
    await start(0, 0, halfThen(() => runner.requestStop(id)), { partialDir });
    await runner.drain();
    expect((await theJob()).status).toBe('canceled');
    expect(await fs.readdir(partialDir)).toEqual([]);
  });

  it('stopped by the service (a deploy): what was half-way is kept for the next start', async () => {
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice });
    const partialDir = await partsDir();
    await start(0, 0, halfThen(() => void runner.shutdown()), { partialDir });
    await runner.drain();
    expect((await theJob()).status).toBe('queued');
    const kept = await fs.readdir(partialDir);
    expect(kept.length).toBe(1);
    expect((await fs.stat(path.join(partialDir, kept[0]!))).size).toBe(2000);
  });

  it('asked to stop (a deploy): the download is broken off, nothing half-copied is kept, and the job waits to carry on', async () => {
    const downloads: string[] = [];
    await start(0, 0, watching(downloads, (pathname) => {
      // the stop arrives while the first file is being asked for
      if (downloads.length === 1 && pathname.endsWith('/a.bin')) void runner.shutdown();
    }));
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice });
    await runner.drain();
    const waiting = await theJob();
    expect(waiting.status).toBe('queued');
    expect(waiting.note).toMatch(/^Carried on after a restart at \d\d:\d\d UTC\. Copying again\.$/);
    expect(readResumed(waiting.note)?.count).toBe(0); // an orderly stop is not counted against the job
    expect(await prisma.fileRevision.count()).toBe(0);
    expect(await stagedFiles()).toBe(0);
    // stopped means stopped: this runner starts nothing more
    await runner.drain();
    expect((await theJob()).status).toBe('queued');

    // the next start: no click needed
    const after: string[] = [];
    await start(0, 0, watching(after));
    await runner.recoverInterrupted();
    await runner.drain();
    expect(await theJob()).toMatchObject({ id: waiting.id, status: 'done', filesDone: 2, filesFailed: 0, note: null });
    expect(after.sort()).toEqual(['/download/big-thing/a.bin', '/download/big-thing/b.bin']);
  });

  it('a job a person stopped stays stopped: across a restart, and when the service is asked to stop too', async () => {
    // stopped while running, and the service dies before the download has wound down
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice });
    const id = (await theJob()).id as string;
    await prisma.itemImportJob.update({ where: { id }, data: { status: 'running' } });
    const stopped = await call('POST', `/internal/import-items/jobs/${id}/cancel`, { userId: alice });
    expect(stopped.json().job).toMatchObject({ status: 'canceled', note: 'Stopped. The files copied so far are kept.' });
    await start();
    await runner.recoverInterrupted();
    await runner.drain();
    expect((await theJob()).status).toBe('canceled');
    expect(await prisma.fileRevision.count()).toBe(0);

    // stopped by the person a moment before the service is asked to stop
    const downloads: string[] = [];
    await start(0, 0, watching(downloads, async () => {
      if (downloads.length !== 1) return;
      const running = await prisma.itemImportJob.findFirstOrThrow({ where: { status: 'running' } });
      await call('POST', `/internal/import-items/jobs/${running.id}/cancel`, { userId: alice });
      void runner.shutdown();
    }));
    expect((await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: alice })).statusCode).toBe(201);
    await runner.drain();
    expect(await theJob()).toMatchObject({ identifier: 'old-book', status: 'canceled' });
    await start();
    await runner.recoverInterrupted();
    await runner.drain();
    expect(await theJob()).toMatchObject({ identifier: 'old-book', status: 'canceled' });
  });

  it('a stop written to the row is noticed by the running job, whoever took the request', async () => {
    const downloads: string[] = [];
    await start(0, 0, watching(downloads, async () => {
      if (downloads.length !== 1) return;
      // as another process would: the row only, no word to this runner
      await prisma.itemImportJob.updateMany({ where: { status: 'running' }, data: { status: 'canceled', finishedAt: new Date(), note: 'Stopped. The files copied so far are kept.' } });
      await new Promise((r) => setTimeout(r, 120)); // longer than the runner's look at the row
    }), { stopPollMs: 20 });
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice });
    await runner.drain();
    expect(await theJob()).toMatchObject({ status: 'canceled', note: 'Stopped. The files copied so far are kept.' });
    expect(await prisma.fileRevision.count()).toBeLessThan(2); // it did not run to its end
  });

  it('a queue check that gets no answer does not stop the import in progress', async () => {
    const key = [0x49414653, 4243] as const;
    let lost = 0;
    const lock = new RunnerLock(TEST_DB_URL!, { key, onLost: () => lost++ });
    try {
      expect(await lock.ensure()).toBe(true);
      const real = (lock as unknown as { connect: () => unknown }).connect.bind(lock);
      const silent = { $queryRaw: () => Promise.reject(new Error('timed out')) };
      (lock as unknown as { connect: () => unknown }).connect = () => silent;
      // a busy server: nothing new is started meanwhile, and nothing running is stopped
      for (let i = 1; i < UNANSWERED_BEFORE_LOST; i++) expect(await lock.ensure()).toBe(false);
      expect(lost).toBe(0);
      // it answers again, the lock is where it was
      (lock as unknown as { connect: () => unknown }).connect = real;
      expect(await lock.ensure()).toBe(true);
      expect(lost).toBe(0);
      // silent for a whole minute: now the work must stop
      (lock as unknown as { connect: () => unknown }).connect = () => silent;
      for (let i = 0; i < UNANSWERED_BEFORE_LOST; i++) await lock.ensure();
      expect(lost).toBe(1);
    } finally {
      await lock.release().catch(() => undefined);
    }
  });

  it('only the process that holds the queue puts jobs back or starts them', async () => {
    const key = [0x49414653, 4242] as const; // not the key a running service uses
    const lost: string[] = [];
    const first = new RunnerLock(TEST_DB_URL!, { key, onLost: () => lost.push('first') });
    const second = new RunnerLock(TEST_DB_URL!, { key });
    try {
      expect(await first.ensure()).toBe(true);
      expect(await first.ensure()).toBe(true);
      expect(await second.ensure()).toBe(false);

      // a job the first (live) process is running; a second process starts up
      await call('POST', '/internal/import-items/jobs', { identifier: 'old-book', userId: alice });
      await prisma.itemImportJob.updateMany({ data: { status: 'running' } });
      await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: bob });
      await start(0, 0, undefined, { lock: second });
      expect(await runner.recoverInterrupted()).toBe(false);
      await runner.drain();
      expect((await prisma.itemImportJob.findMany({ orderBy: { createdAt: 'asc' } })).map((j) => j.status)).toEqual(['running', 'queued']);
      await runner.shutdown(); // (clears its "look again later" timer)

      // the first process's database connection breaks: it must stop, the second takes over
      await prisma.$executeRawUnsafe(
        `SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND classid = ${key[0]} AND objid = ${key[1]}`,
      );
      await start(0, 0, undefined, { lock: second });
      expect(await runner.recoverInterrupted()).toBe(true);
      // (the check that meets the dead connection gets no answer; the next one sees the lock gone)
      for (let i = 0; i < 3 && lost.length === 0; i++) expect(await first.ensure()).toBe(false);
      expect(lost).toEqual(['first']);
      await runner.drain();
      expect(await prisma.itemImportJob.count({ where: { status: 'done' } })).toBe(2);

      // a connection that broke and came back: the lock can be taken again when nobody else
      // has it, but the work that was in progress is told to stop all the same
      await second.release();
      expect(await first.ensure()).toBe(true);
      await prisma.$executeRawUnsafe(
        `SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND classid = ${key[0]} AND objid = ${key[1]}`,
      );
      let again = false;
      for (let i = 0; i < 20 && !again; i++) again = await first.ensure(); // (the first try may find the old connection dead)
      expect(again).toBe(true);
      expect(lost).toEqual(['first', 'first']);
    } finally {
      await first.release().catch(() => undefined);
      await second.release().catch(() => undefined);
    }
  });

  it('a runner told the queue is no longer its own stops and records nothing', async () => {
    const downloads: string[] = [];
    await start(0, 0, watching(downloads, () => {
      if (downloads.length === 1) runner.abandon();
    }));
    await call('POST', '/internal/import-items/jobs', { identifier: 'big-thing', userId: alice });
    await runner.drain();
    expect(await theJob()).toMatchObject({ status: 'running', note: null }); // the other process's to put back
    expect(await prisma.fileRevision.count()).toBe(0);
  });
});

describeDb('the database keeps an owner', () => {
  let prisma: PrismaClient;
  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await prisma.$executeRawUnsafe('TRUNCATE auth."user" RESTART IDENTITY CASCADE;');
  });
  afterAll(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE auth."user" RESTART IDENTITY CASCADE;');
    await prisma.$disconnect();
  });

  it('refuses to delete or demote the last owner, by any path, and allows it once there is another', async () => {
    const one = await prisma.user.create({ data: { name: 'one', email: 'one@x.test', role: 'owner' } });
    await expect(prisma.user.delete({ where: { id: one.id } })).rejects.toThrow(/only owner/);
    await expect(prisma.user.update({ where: { id: one.id }, data: { role: 'admin' } })).rejects.toThrow(/only owner/);
    // other changes to the last owner are fine
    await prisma.user.update({ where: { id: one.id }, data: { name: 'renamed' } });
    const two = await prisma.user.create({ data: { name: 'two', email: 'two@x.test', role: 'owner' } });
    // both at once: exactly one may go
    const results = await Promise.allSettled([
      prisma.user.delete({ where: { id: one.id } }),
      prisma.user.update({ where: { id: two.id }, data: { role: 'admin' } }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.user.count({ where: { role: 'owner' } })).toBe(1);
  });
});
