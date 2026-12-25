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
import { GAVE_UP_NOTE, ItemImportRunner, MAX_RESUMES } from '../import/itemImportJobs.js';

/**
 * Importing everything an archive.org account uploaded, against the TEST database with a FAKE
 * archive.org (nothing is ever requested from the real one). Gated like the other `*.db.test.ts`.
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

/** One page of an account's uploads, shaped as archive.org answers. */
function uploadsPage(total: number, hits: Array<{ identifier: string; mediatype?: string; item_size?: number }>): string {
  return JSON.stringify({
    response: {
      body: {
        page_elements: {
          uploads: {
            hits: {
              total,
              returned: hits.length,
              hits: hits.map((h) => ({
                hit_type: 'item',
                fields: { identifier: h.identifier, mediatype: h.mediatype ?? 'texts', item_size: h.item_size ?? 100 },
              })),
            },
          },
        },
      },
    },
  });
}

interface World {
  /** account name → what its upload list shows, newest first */
  accounts: Record<string, Array<{ identifier: string; mediatype?: string }>>;
  /** item name → its files; an item listed but absent here answers as a dark item does */
  items: Record<string, Record<string, Buffer>>;
  /** what archive.org says the list's length is, when it differs from the truth */
  claimedTotal?: number;
  listRequests: number;
  metadataRequests: string[];
}

function fakeArchive(w: World): typeof fetch {
  return (async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    if (url.hostname !== 'archive.org') throw new Error(`asked another host: ${url.hostname}`);
    if (url.pathname === '/services/search/beta/page_production/') {
      w.listRequests += 1;
      const list = w.accounts[(url.searchParams.get('page_target') ?? '').slice(1)];
      if (!list) {
        return new Response(
          JSON.stringify({ response: { error: { message: 'backend_request account_extra_info: could not fetch an account with user item identifier @x' } } }),
          { status: 400 },
        );
      }
      const size = Number(url.searchParams.get('hits_per_page'));
      const page = Number(url.searchParams.get('page'));
      return new Response(uploadsPage(w.claimedTotal ?? list.length, list.slice((page - 1) * size, page * size).map((h) => ({ ...h, item_size: 1000 }))));
    }
    const meta = /^\/metadata\/(.+)$/.exec(url.pathname);
    if (meta) {
      const id = decodeURIComponent(meta[1]!);
      w.metadataRequests.push(id);
      const files = w.items[id];
      if (!files) return new Response('{}');
      return new Response(JSON.stringify({
        metadata: { identifier: id, mediatype: 'texts', title: `Title of ${id}` },
        files: Object.entries(files).map(([name, b]) => ({
          name, source: 'original', size: String(b.length), md5: hex('md5', b), sha1: hex('sha1', b),
        })),
      }));
    }
    const dl = /^\/download\/([^/]+)\/(.+)$/.exec(url.pathname);
    const bytes = dl ? w.items[decodeURIComponent(dl[1]!)]?.[decodeURIComponent(dl[2]!)] : undefined;
    return bytes ? new Response(bytes) : new Response('nf', { status: 404 });
  }) as unknown as typeof fetch;
}

describeDb('importing what an archive.org account uploaded', () => {
  let prisma: PrismaClient;
  let app: FastifyInstance;
  let runner: ItemImportRunner;
  let world: World;
  let alice: string;
  let bob: string;
  const roots: string[] = [];

  const call = (method: 'GET' | 'POST', url: string, body?: unknown, signed = true) =>
    app.inject({
      method,
      url,
      headers: {
        ...(signed
          ? { [INTERNAL_CALL_HEADER]: signInternalCall('import-items', SECRET, Date.now(), internalCallBinding(method, url, body)) }
          : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
  const accountsOf = async (userId: string, all = false) =>
    (await call('GET', `/internal/import-items/accounts?userId=${userId}${all ? '&all=1' : ''}`)).json().accounts as Array<Record<string, any>>;

  async function start(
    opts: { maxStorageBytesPerUser?: number; wrap?: (inner: typeof fetch) => typeof fetch; pageSize?: number; limit?: number } = {},
  ) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-accountimport-'));
    roots.push(dir);
    const blobStore = new LocalFsBlobStore(dir);
    const repo = new PrismaItemRepository(prisma);
    const fetchImpl = (opts.wrap ?? ((f) => f))(fakeArchive(world));
    const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
    const pageSize = opts.pageSize ?? 2;
    const limit = opts.limit ?? 100;
    runner = new ItemImportRunner({
      prisma, repo, blobStore, maxUploadBytes: 0, maxStorageBytesPerUser: opts.maxStorageBytesPerUser ?? 0,
      log: silent, fetchImpl, sleep: async () => undefined, patienceMs: 60_000,
      accountPageSize: pageSize, accountListLimit: limit,
    });
    const importJobs = { prisma, runner, fetchImpl, accountList: { pageSize, limit, sleep: async () => undefined } };
    app = buildServer(loadConfig(env), { blobStore, repo, keypairVerifier: new InMemoryKeypairVerifier(), importJobs });
    runner.kick = () => undefined; // the tests drain the queue themselves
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
        'items.takedown, items.quota, items.audit_log, items.item_import_job, items.account_import, auth."user" RESTART IDENTITY CASCADE;',
    );
    alice = (await prisma.user.create({ data: { name: 'alice', email: 'alice@x.test', role: 'uploader' } })).id;
    bob = (await prisma.user.create({ data: { name: 'bob', email: 'bob@x.test', role: 'uploader' } })).id;
    world = {
      accounts: {
        some_one: [
          { identifier: 'third-tape' }, { identifier: 'my-collection', mediatype: 'collection' },
          { identifier: 'second-book' }, { identifier: 'first-book' },
        ],
      },
      items: {
        'first-book': { 'a.txt': Buffer.from('first\n') },
        'second-book': { 'b.txt': Buffer.from('second\n') },
        'third-tape': { 'c.txt': Buffer.from('third\n') },
      },
      listRequests: 0,
      metadataRequests: [],
    };
    await start();
  });

  it('answers nothing without the web app\'s signature', async () => {
    for (const [m, u] of [
      ['POST', '/internal/import-items/accounts/plan'], ['GET', '/internal/import-items/accounts?userId=x'],
      ['POST', '/internal/import-items/accounts'], ['POST', '/internal/import-items/accounts/abc/check'],
      ['POST', '/internal/import-items/accounts/abc/cancel'],
      ['POST', '/internal/import-items/accounts/clear'], ['POST', '/internal/import-items/jobs/clear'],
    ] as const) {
      expect((await call(m, u, m === 'POST' ? { handle: '@some_one', userId: alice } : undefined, false)).statusCode).toBe(404);
    }
    expect(world.listRequests).toBe(0);
    expect(await prisma.accountImport.count()).toBe(0);
  });

  it('only an account name gets through, and it never chooses the host', async () => {
    for (const bad of ['', 'some_one', 'first-book', '@has space', '@a/b', 'https://evil.example/details/@some_one', '@a&page_target=@b']) {
      for (const path of ['/internal/import-items/accounts/plan', '/internal/import-items/accounts']) {
        const res = await call('POST', path, { handle: bad, userId: alice });
        expect(res.statusCode, `${path} ${bad}`).toBe(400);
        expect(res.json().error).toMatch(/archive\.org account/);
      }
    }
    expect(world.listRequests).toBe(0);
    expect(await prisma.accountImport.count()).toBe(0);
  });

  it('says what an import would bring before anything is copied', async () => {
    const res = await call('POST', '/internal/import-items/accounts/plan', { handle: 'https://archive.org/details/@some_one', userId: alice });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      handle: 'some_one', found: 3, alreadyHere: 0, toImport: 3, cannot: 0, collectionsLeftOut: 1,
      totalBytes: 3000, sizeKnownFor: 3, cutShort: null,
    });
    expect(await prisma.item.count()).toBe(0);
    expect(await prisma.accountImport.count()).toBe(0);
    expect((await call('POST', '/internal/import-items/accounts/plan', { handle: '@nobody_here', userId: alice })).statusCode).toBe(404);
  });

  it('clearing forgets ended imports — your own, never one still at work — and keeps the items', async () => {
    const admin = (await prisma.user.create({ data: { name: 'cl', email: 'cl@x.test', role: 'admin' } })).id;
    await call('POST', '/internal/import-items/accounts', { handle: '@some_one', userId: alice, visibility: 'private' });
    await runner.drain();
    const items = await prisma.item.count();
    expect(items).toBeGreaterThan(0);
    expect(await accountsOf(alice)).toHaveLength(1);
    // someone else clearing leaves alice's alone
    expect((await call('POST', '/internal/import-items/accounts/clear', { userId: admin })).json()).toEqual({ cleared: 0 });
    expect(await accountsOf(alice)).toHaveLength(1);
    // an account being checked again is at work: it stays
    await prisma.accountImport.updateMany({ data: { status: 'importing' } });
    expect((await call('POST', '/internal/import-items/accounts/clear', { userId: alice })).json()).toEqual({ cleared: 0 });
    await prisma.accountImport.updateMany({ data: { status: 'done' } });
    expect((await call('POST', '/internal/import-items/accounts/clear', { userId: alice })).json()).toEqual({ cleared: 1 });
    expect(await accountsOf(alice)).toHaveLength(0);
    expect(await prisma.itemImportJob.count()).toBe(0);
    expect(await prisma.item.count()).toBe(items);

    // single item imports: ended ones go, a waiting one stays; staff clear everyone's
    await prisma.itemImportJob.createMany({
      data: [
        { identifier: 'one', requestedById: alice, status: 'done' },
        { identifier: 'two', requestedById: alice, status: 'failed' },
        { identifier: 'three', requestedById: alice, status: 'queued' },
      ],
    });
    expect((await call('POST', '/internal/import-items/jobs/clear', { userId: admin })).json()).toEqual({ cleared: 0 });
    expect((await call('POST', '/internal/import-items/jobs/clear', { userId: admin, staff: true })).json()).toEqual({ cleared: 2 });
    expect((await prisma.itemImportJob.findMany()).map((j) => j.identifier)).toEqual(['three']);
    await prisma.itemImportJob.deleteMany();
  });

  it('imports every upload once; checking again fetches only what is new', async () => {
    const started = await call('POST', '/internal/import-items/accounts', { handle: '@some_one', userId: alice, visibility: 'private' });
    expect(started.statusCode).toBe(201);
    expect(started.json().account).toMatchObject({ handle: 'some_one', status: 'queued' });
    await runner.drain();

    let [acc] = await accountsOf(alice);
    expect(acc).toMatchObject({ status: 'done', found: 3, alreadyHere: 0, imported: 3, missing: 0, waiting: 0, cutShort: false });
    expect(acc!.note).toBe('3 uploads found: 0 already here, 3 imported, 0 could not be fetched.');
    expect(acc!.lastChecked).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const items = await prisma.item.findMany({ orderBy: { identifier: 'asc' } });
    expect(items.map((i) => i.identifier)).toEqual(['first-book', 'second-book', 'third-tape']); // the collection is not an upload
    expect(items.every((i) => i.createdById === alice && i.visibility === 'private')).toBe(true);
    // oldest first, and listed with their account, not among the single-item imports
    expect(world.metadataRequests).toEqual(['first-book', 'second-book', 'third-tape']);
    expect((await call('GET', `/internal/import-items/jobs?userId=${alice}`)).json().jobs).toEqual([]);

    // nothing new: nothing is asked for again
    world.metadataRequests = [];
    const again = await call('POST', `/internal/import-items/accounts/${acc!.id}/check`, { userId: alice });
    expect(again.statusCode).toBe(200);
    await runner.drain();
    [acc] = await accountsOf(alice);
    expect(acc).toMatchObject({ status: 'done', found: 3, alreadyHere: 3, imported: 0, missing: 0 });
    expect(world.metadataRequests).toEqual([]);
    expect(await prisma.accountImport.count()).toBe(1);

    // a new upload appears on archive.org: only that one is fetched
    world.accounts.some_one!.unshift({ identifier: 'fourth-film' });
    world.items['fourth-film'] = { 'd.txt': Buffer.from('fourth\n') };
    // pasting the link again is the same as pressing "check": still one record
    expect((await call('POST', '/internal/import-items/accounts', { handle: 'archive.org/details/@Some_One', userId: alice, visibility: 'private' })).statusCode).toBe(201);
    await runner.drain();
    [acc] = await accountsOf(alice);
    expect(acc).toMatchObject({ status: 'done', found: 4, alreadyHere: 3, imported: 1, missing: 0 });
    expect(world.metadataRequests).toEqual(['fourth-film']);
    expect(await prisma.item.count()).toBe(4);
    expect(await prisma.accountImport.count()).toBe(1);
    expect(await prisma.itemFile.count()).toBe(4); // one file each, none twice
  });

  it('an upload archive.org no longer offers is counted as not fetched, with the reason; the rest arrive', async () => {
    delete world.items['second-book']; // listed, but its description is empty: a dark item
    await call('POST', '/internal/import-items/accounts', { handle: '@some_one', userId: alice });
    await runner.drain();
    const [acc] = await accountsOf(alice);
    expect(acc).toMatchObject({ status: 'incomplete', found: 3, imported: 2, missing: 1 });
    expect(acc!.note.split('\n')).toEqual([
      '3 uploads found: 0 already here, 2 imported, 1 could not be fetched. Checking again fetches only what is missing.',
      'second-book: archive.org no longer offers it',
    ]);
    // it comes back: the next check fetches that one only
    world.items['second-book'] = { 'b.txt': Buffer.from('second\n') };
    world.metadataRequests = [];
    await call('POST', `/internal/import-items/accounts/${acc!.id}/check`, { userId: alice });
    await runner.drain();
    expect(world.metadataRequests).toEqual(['second-book']);
    expect((await accountsOf(alice))[0]).toMatchObject({ status: 'done', alreadyHere: 2, imported: 1, missing: 0 });
  });

  it('will not add to someone else\'s item, or to one made unavailable; staff may add to another\'s', async () => {
    const repo = new PrismaItemRepository(prisma);
    await repo.ensureItem({ identifier: 'first-book', createdById: bob, visibility: 'private', createIfAbsent: true });
    await repo.ensureItem({ identifier: 'third-tape', createdById: alice, visibility: 'public', createIfAbsent: true });
    await prisma.item.update({ where: { identifier: 'third-tape' }, data: { darkenedAt: new Date() } });

    const plan = (await call('POST', '/internal/import-items/accounts/plan', { handle: '@some_one', userId: alice })).json();
    expect(plan).toMatchObject({ found: 3, toImport: 1, cannot: 2, alreadyHere: 0 });

    await call('POST', '/internal/import-items/accounts', { handle: '@some_one', userId: alice });
    await runner.drain();
    const [acc] = await accountsOf(alice);
    expect(acc).toMatchObject({ status: 'incomplete', found: 3, imported: 1, missing: 2 });
    expect(acc!.note).toMatch(/first-book: an item with that name here belongs to someone else/);
    expect(acc!.note).toMatch(/third-tape: an item with that name was made unavailable here/);
    expect(world.metadataRequests).toEqual(['second-book']); // the refused ones were never asked for
    expect(await prisma.item.findUnique({ where: { identifier: 'first-book' }, include: { files: true } })).toMatchObject({ createdById: bob, files: [] });

    // an administrator's own import of the same account does add to bob's item
    const admin = (await prisma.user.create({ data: { name: 'ad', email: 'ad@x.test', role: 'admin' } })).id;
    await call('POST', '/internal/import-items/accounts', { handle: '@some_one', userId: admin, staff: true });
    await runner.drain();
    const mine = (await accountsOf(admin)).find((a) => a.requestedById === admin)!;
    expect(mine).toMatchObject({ found: 3, alreadyHere: 1, imported: 1, missing: 1 });
    const first = await prisma.item.findUnique({ where: { identifier: 'first-book' }, include: { files: true } });
    expect(first!.createdById).toBe(bob);
    expect(first!.files).toHaveLength(1);
    // staff see everyone's; a person sees their own
    expect(await accountsOf(admin, true)).toHaveLength(2);
    expect(await accountsOf(bob)).toHaveLength(0);
  });

  it('stops at the storage limit: the remaining items are not started, and it says so', async () => {
    world.items = {
      'first-book': { 'a.bin': Buffer.alloc(4000, 1) },
      'second-book': { 'b.bin': Buffer.alloc(4000, 2) },
      'third-tape': { 'c.bin': Buffer.alloc(4000, 3) },
    };
    await start({ maxStorageBytesPerUser: 6000 });
    await call('POST', '/internal/import-items/accounts', { handle: '@some_one', userId: alice });
    await runner.drain();
    const [acc] = await accountsOf(alice);
    expect(acc).toMatchObject({ status: 'failed', found: 3, imported: 1, missing: 2, waiting: 0 });
    expect(acc!.note.split('\n')[0]).toMatch(/storage limit of this account was reached, so the remaining items were not started/);
    expect(world.metadataRequests).toEqual(['first-book', 'second-book']); // the third was never asked for
    expect(await prisma.itemImportJob.count({ where: { status: 'queued' } })).toBe(0);
    expect(await prisma.itemFile.count()).toBe(1);
  });

  it('more imports join the queue; the same account is not imported twice at once; only its owner or staff may stop it', async () => {
    expect((await call('POST', '/internal/import-items/accounts', { handle: '@some_one', userId: alice })).statusCode).toBe(201);
    expect((await call('POST', '/internal/import-items/accounts', { handle: '@SOME_ONE', userId: bob })).json().error).toMatch(/already being imported/);
    world.accounts.other = [{ identifier: 'first-book' }];
    const second = await call('POST', '/internal/import-items/accounts', { handle: '@other', userId: alice });
    expect(second.statusCode).toBe(201);
    const other = (await accountsOf(alice)).find((a) => a.handle.toLowerCase() === 'other');
    expect((await call('POST', `/internal/import-items/accounts/${other!.id}/cancel`, { userId: alice })).json().account.status).toBe('canceled');
    const acc = (await accountsOf(alice)).find((a) => a.handle.toLowerCase() === 'some_one');
    expect((await call('POST', `/internal/import-items/accounts/${acc!.id}/cancel`, { userId: bob })).statusCode).toBe(404);
    expect((await call('POST', `/internal/import-items/accounts/${acc!.id}/check`, { userId: bob })).statusCode).toBe(404);
    expect((await call('POST', `/internal/import-items/accounts/${acc!.id}/cancel`, { userId: alice })).json().account.status).toBe('canceled');
    await runner.drain();
    expect(world.listRequests).toBe(0);
    expect(await prisma.item.count()).toBe(0);
    // while bob has a single item waiting, an account of his waits behind it
    expect((await call('POST', '/internal/import-items/jobs', { identifier: 'first-book', userId: bob })).statusCode).toBe(201);
    expect((await call('POST', '/internal/import-items/accounts', { handle: '@other', userId: bob })).statusCode).toBe(201);
  });

  it('stopped while items are waiting: none of them starts, and the counts say what happened', async () => {
    await call('POST', '/internal/import-items/accounts', { handle: '@some_one', userId: alice });
    // let the list arrive and the first item be imported, then stop
    const realFetch = fakeArchive(world);
    let stopped = false;
    await start({
      wrap: () => (async (input: string | URL | Request, init?: RequestInit) => {
        const res = await realFetch(input, init);
        if (!stopped && String(input).includes('/download/first-book/')) {
          stopped = true;
          const id = (await prisma.accountImport.findFirstOrThrow()).id;
          await call('POST', `/internal/import-items/accounts/${id}/cancel`, { userId: alice });
        }
        return res;
      }) as unknown as typeof fetch,
    });
    await runner.drain();
    const [acc] = await accountsOf(alice);
    expect(acc!.status).toBe('canceled');
    expect(acc!.note).toMatch(/^Stopped\. 3 uploads found/);
    expect(world.metadataRequests).toEqual(['first-book']);
    expect(await prisma.itemImportJob.count({ where: { status: { in: ['queued', 'running'] } } })).toBe(0);
  });

  it('a list cut short is never reported as done', async () => {
    // archive.org says there are 9 entries but hands over 4
    world.claimedTotal = 9;
    const plan = (await call('POST', '/internal/import-items/accounts/plan', { handle: '@some_one', userId: alice })).json();
    expect(plan.cutShort).toMatch(/fewer uploads than it said/);
    await call('POST', '/internal/import-items/accounts', { handle: '@some_one', userId: alice });
    await runner.drain();
    let [acc] = await accountsOf(alice);
    expect(acc).toMatchObject({ status: 'incomplete', cutShort: true, found: 3, imported: 3, missing: 0 });
    expect(acc!.note).toMatch(/3 imported.*some were not looked at\. Check again later\./);

    // more uploads than can be listed at once
    delete world.claimedTotal;
    await start({ pageSize: 1, limit: 2 });
    await call('POST', `/internal/import-items/accounts/${acc!.id}/check`, { userId: alice });
    await runner.drain();
    [acc] = await accountsOf(alice);
    expect(acc).toMatchObject({ status: 'incomplete', cutShort: true });
    expect(acc!.note).toMatch(/only the newest/);
  });

  it('rate limited while listing: a short one only delays; one that never ends is reported, nothing is called done', async () => {
    let n = 0;
    await start({
      wrap: (inner) => (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes('page_production') && ++n === 2) return new Response('slow', { status: 429, headers: { 'retry-after': '3' } });
        return inner(input, init);
      }) as unknown as typeof fetch,
    });
    await call('POST', '/internal/import-items/accounts', { handle: '@some_one', userId: alice });
    await runner.drain();
    let [acc] = await accountsOf(alice);
    expect(acc).toMatchObject({ status: 'done', found: 3, imported: 3 });

    // from the second page on, archive.org only ever says "slow down"
    world.accounts.some_one!.unshift({ identifier: 'fourth-film' }, { identifier: 'fifth-film' });
    world.items['fourth-film'] = { 'd.txt': Buffer.from('4\n') };
    world.items['fifth-film'] = { 'e.txt': Buffer.from('5\n') };
    n = 0;
    await start({
      wrap: (inner) => (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes('page_production') && ++n >= 2) return new Response('slow', { status: 503 });
        return inner(input, init);
      }) as unknown as typeof fetch,
    });
    await call('POST', `/internal/import-items/accounts/${acc!.id}/check`, { userId: alice });
    await runner.drain();
    [acc] = await accountsOf(alice);
    expect(acc).toMatchObject({ status: 'incomplete', cutShort: true, found: 2, imported: 2 });
    expect(acc!.note).toMatch(/asked to slow down before the whole list of uploads had arrived/);

    // not even the first page: failed, nothing copied, nothing claimed
    await start({ wrap: (inner) => (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes('page_production') ? new Response('slow', { status: 429 }) : inner(input, init)) as unknown as typeof fetch });
    await call('POST', `/internal/import-items/accounts/${acc!.id}/check`, { userId: alice });
    await runner.drain();
    [acc] = await accountsOf(alice);
    expect(acc).toMatchObject({ status: 'failed', found: 0 });
    expect(acc!.note).toMatch(/slow down right now.*Nothing was copied/);
  });

  it('an account archive.org does not have fails plainly; an interrupted listing is asked again', async () => {
    await call('POST', '/internal/import-items/accounts', { handle: '@nobody_here', userId: alice });
    await runner.drain();
    expect((await accountsOf(alice))[0]).toMatchObject({ status: 'failed', note: 'archive.org has no account with that name.' });

    await call('POST', '/internal/import-items/accounts', { handle: '@some_one', userId: bob });
    await prisma.accountImport.updateMany({ where: { requestedById: bob }, data: { status: 'listing' } }); // the service stopped here
    await runner.recoverInterrupted();
    await runner.drain();
    expect((await accountsOf(bob))[0]).toMatchObject({ status: 'done', imported: 3 });
  });
  it('a restart in the middle: the account import stays open, the item carries on, and the counts come out right', async () => {
    await call('POST', '/internal/import-items/accounts', { handle: '@some_one', userId: alice });
    // first-book is copied; the service is asked to stop while second-book is being fetched
    const realFetch = fakeArchive(world);
    await start({
      wrap: () => (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes('/download/second-book/')) void runner.shutdown();
        return realFetch(input, init);
      }) as unknown as typeof fetch,
    });
    await runner.drain();
    let [acc] = await accountsOf(alice);
    expect(acc).toMatchObject({ status: 'importing', found: 3, imported: 1, missing: 0, waiting: 2 });
    const children = () => prisma.itemImportJob.findMany({ orderBy: { createdAt: 'asc' }, select: { identifier: true, status: true, note: true } });
    expect((await children()).map((j) => [j.identifier, j.status])).toEqual([
      ['first-book', 'done'], ['second-book', 'queued'], ['third-tape', 'queued'],
    ]);

    // this time the service is killed outright while second-book is running
    await prisma.itemImportJob.updateMany({ where: { identifier: 'second-book' }, data: { status: 'running' } });
    world.metadataRequests.length = 0;
    await start();
    await runner.recoverInterrupted();
    [acc] = await accountsOf(alice);
    expect(acc).toMatchObject({ status: 'importing', imported: 1, missing: 0, waiting: 2 });
    expect((await children())[1]!.note).toMatch(/^Carried on after a restart at \d\d:\d\d UTC\.$/);
    await runner.drain();
    [acc] = await accountsOf(alice);
    expect(acc).toMatchObject({ status: 'done', found: 3, alreadyHere: 0, imported: 3, missing: 0, waiting: 0 });
    expect(world.metadataRequests).toEqual(['second-book', 'third-tape']); // first-book was not touched again
    expect(await prisma.itemImportJob.count()).toBe(3); // the same three jobs, none added
  });

  it('an item of an account import that keeps being cut off is counted as not fetched; the rest go on', async () => {
    await call('POST', '/internal/import-items/accounts', { handle: '@some_one', userId: alice });
    // the list arrives, then the first item is cut off again and again
    await start({ wrap: (inner) => (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes('/metadata/first-book')) void runner.shutdown();
      return inner(input, init);
    }) as unknown as typeof fetch });
    await runner.drain();
    for (let n = 0; n <= MAX_RESUMES; n++) {
      await prisma.itemImportJob.updateMany({ where: { identifier: 'first-book' }, data: { status: 'running' } });
      await start();
      await runner.recoverInterrupted();
    }
    expect(await prisma.itemImportJob.findFirstOrThrow({ where: { identifier: 'first-book' } })).toMatchObject({ status: 'failed', note: GAVE_UP_NOTE });
    await start();
    await runner.drain();
    const [acc] = await accountsOf(alice);
    expect(acc).toMatchObject({ status: 'incomplete', found: 3, imported: 2, missing: 1 });
    expect(acc!.note).toMatch(/first-book: cut off by a restart 6 times in a row/);
  });

  it('asked to stop while the list of uploads is arriving: the account import waits and is asked again', async () => {
    await call('POST', '/internal/import-items/accounts', { handle: '@some_one', userId: alice });
    await start({ wrap: (inner) => (async (input: string | URL | Request, init?: RequestInit) => {
      void runner.shutdown();
      return inner(input, init);
    }) as unknown as typeof fetch });
    await runner.drain();
    expect((await accountsOf(alice))[0]).toMatchObject({ status: 'queued' });
    expect(await prisma.itemImportJob.count()).toBe(0);
    await start();
    await runner.recoverInterrupted();
    await runner.drain();
    expect((await accountsOf(alice))[0]).toMatchObject({ status: 'done', imported: 3 });
  });

  it('stopping an account import stops the item being copied on its row too, so a restart does not bring it back', async () => {
    await call('POST', '/internal/import-items/accounts', { handle: '@some_one', userId: alice });
    await runner.drain(); // (everything imported; make one look as if it were still running in a dead process)
    await prisma.accountImport.updateMany({ data: { status: 'importing', finishedAt: null } });
    await prisma.itemImportJob.updateMany({ where: { identifier: 'third-tape' }, data: { status: 'running', finishedAt: null } });
    const id = (await prisma.accountImport.findFirstOrThrow()).id;
    await call('POST', `/internal/import-items/accounts/${id}/cancel`, { userId: alice });
    expect(await prisma.itemImportJob.findFirstOrThrow({ where: { identifier: 'third-tape' } })).toMatchObject({ status: 'canceled' });
    await start();
    await runner.recoverInterrupted();
    await runner.drain();
    expect(await prisma.itemImportJob.count({ where: { status: { in: ['queued', 'running'] } } })).toBe(0);
    expect((await accountsOf(alice))[0]).toMatchObject({ status: 'canceled' });
  });
});
