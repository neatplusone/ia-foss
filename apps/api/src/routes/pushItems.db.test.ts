import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@ia-foss/db';
import { ACCESS_RESTRICTED_KEY, INTERNAL_CALL_HEADER, LOCKED_FILE_KEY, internalCallBinding, loadConfig, sealSecret, signInternalCall } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../server.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';
import { PrismaItemRepository } from '../repo/prisma.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { ARCHIVE_ORG_KEYS_PURPOSE, ItemPushRunner } from '../export/itemPushJobs.js';
import { metadataHeaders, metadataPatch } from '../export/iaPush.js';

/**
 * Sending items to archive.org, against the TEST database with a FAKE archive.org that records
 * every request (nothing is ever sent to the real one).
 */
const TEST_DB_URL = process.env.ITEMS_TEST_DATABASE_URL;
if (TEST_DB_URL) {
  const name = new URL(TEST_DB_URL).pathname.replace(/^\//, '').replace(/\?.*$/, '');
  if (!name.endsWith('_test')) throw new Error(`Refusing to run destructive DB tests against "${name}".`);
}
const describeDb = TEST_DB_URL ? describe : describe.skip;

const SECRET = 'k'.repeat(40);
const env = {
  IA_BASE_URL: 'https://archive.example.org', IA_REPLAY_BASE_URL: 'https://replay.example.net',
  IA_DOWNLOAD_BASE_URL: 'https://dl.example.com', DATABASE_URL: 'postgresql://u:p@localhost:5432/ia',
  REDIS_URL: 'redis://localhost:6379', IA_AUTH_SECRET: SECRET, S3_BUCKET: 'ia', S3_ACCESS_KEY_ID: 'key', S3_SECRET_ACCESS_KEY: 'secret',
};
const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex');

interface Seen { method: string; host: string; path: string; headers: Record<string, string>; body: Buffer }

/** A fake archive.org: remembers items, accepts only the right keys, records what it was asked. */
function fakeArchive(opts: { keys: string; busyOnce?: boolean; redirectTo?: string } ) {
  const items = new Map<string, { metadata: Record<string, unknown>; files: Map<string, { bytes: Buffer; source: string; format?: string }> }>();
  const seen: Seen[] = [];
  let busy = opts.busyOnce === true;
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const method = (init.method ?? 'GET').toUpperCase();
    let body = Buffer.alloc(0);
    if (init.body instanceof ReadableStream) {
      const parts: Buffer[] = [];
      for await (const c of Readable.fromWeb(init.body as never)) parts.push(Buffer.from(c as Uint8Array));
      body = Buffer.concat(parts);
    } else if (typeof init.body === 'string') body = Buffer.from(init.body);
    seen.push({ method, host: url.hostname, path: url.pathname, headers, body });
    const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

    const meta = /^\/metadata\/(.+)$/.exec(url.pathname);
    if (meta && url.hostname === 'archive.org') {
      const id = decodeURIComponent(meta[1]!);
      const it = items.get(id);
      if (method === 'GET') {
        if (!it) return json({});
        return json({
          metadata: it.metadata,
          files: [...it.files].map(([name, f]) => ({ name, source: f.source, size: String(f.bytes.length), md5: md5(f.bytes), ...(f.format ? { format: f.format } : {}) })),
        });
      }
      const form = new URLSearchParams(body.toString());
      if (`${form.get('access')}:${form.get('secret')}` !== opts.keys) return json({ success: false, error: 'not allowed' }, 403);
      for (const op of JSON.parse(form.get('-patch') ?? '[]') as { path: string; value: unknown }[]) it!.metadata[op.path.slice(1)] = op.value;
      return json({ success: true, task_id: 1 });
    }
    if (url.hostname === 's3.us.archive.org' || url.hostname === 'ia800.us.archive.org') {
      if (headers.authorization !== `LOW ${opts.keys}`) {
        return new Response('<Error><Code>AccessDenied</Code><Message>The keys are not valid</Message></Error>', { status: 403 });
      }
      if (opts.redirectTo && url.hostname === 's3.us.archive.org' && method === 'PUT') {
        return new Response(null, { status: 307, headers: { location: `${opts.redirectTo}${url.pathname}` } });
      }
      if (busy && method === 'PUT') {
        busy = false;
        return new Response('<Error><Code>SlowDown</Code><Message>Please reduce your request rate.</Message></Error>', { status: 503 });
      }
      const [, id, ...rest] = url.pathname.split('/').map(decodeURIComponent);
      const name = rest.join('/');
      if (method === 'PUT') {
        if (headers['content-md5'] !== Buffer.from(md5(body), 'hex').toString('base64')) return new Response('bad digest', { status: 400 });
        let it = items.get(id!);
        if (!it) {
          if (headers['x-archive-auto-make-bucket'] !== '1') return new Response('no bucket', { status: 404 });
          it = { metadata: { identifier: id }, files: new Map() };
          for (const [k, v] of Object.entries(headers)) {
            const m = /^x-archive-meta(\d\d)-(.+)$/.exec(k);
            if (!m) continue;
            const key = m[2]!.replace(/--/g, '_');
            const value = /^uri\((.*)\)$/.test(v) ? decodeURIComponent(v.slice(4, -1)) : v;
            const cur = it.metadata[key];
            it.metadata[key] = cur === undefined ? value : [...(Array.isArray(cur) ? cur : [cur]), value];
          }
          items.set(id!, it);
        }
        it.files.set(name, { bytes: body, source: 'original' });
        return new Response('', { status: 200 });
      }
      if (method === 'DELETE') {
        items.get(id!)?.files.delete(name);
        return new Response(null, { status: 204 });
      }
    }
    return new Response('nf', { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, items, seen };
}

describe('what is sent as an item\'s description', () => {
  it('builds numbered headers, wraps anything not plain, and leaves out what is not ours to set', () => {
    const h = metadataHeaders({
      mediatype: 'texts',
      metadata: { title: ['A título'], subject: ['one', 'two words'], collection: ['my-local'], uploader: ['x@y'], 'x-archive-source': ['z'], external_identifier: ['urn:x'] },
    });
    expect(h['x-archive-meta00-mediatype']).toBe('texts');
    expect(h['x-archive-meta00-collection']).toBe('opensource');
    expect(h['x-archive-meta00-title']).toBe('uri(A%20t%C3%ADtulo)');
    expect(h['x-archive-meta00-subject']).toBe('one');
    expect(h['x-archive-meta01-subject']).toBe('uri(two%20words)');
    expect(h['x-archive-meta00-external--identifier']).toBe('urn:x');
    expect(Object.keys(h).some((k) => /uploader|x-archive-source|my-local/.test(k + h[k]))).toBe(false);
    for (const v of Object.values(h)) expect(v).toMatch(/^[\x21-\x7e]+$/); // nothing that could break a header
  });
  it('patches only what differs and never removes', () => {
    expect(
      metadataPatch(
        { title: ['New'], subject: ['a', 'b'], creator: ['Same'], collection: ['local'], notes: [''] },
        { title: 'Old', subject: ['a', 'b'], creator: 'Same', description: 'only there' },
      ),
    ).toEqual([{ op: 'add', path: '/title', value: 'New' }]);
  });
});

describeDb('sending items to archive.org for their owners', () => {
  let prisma: PrismaClient;
  let app: FastifyInstance;
  let runner: ItemPushRunner;
  let repo: PrismaItemRepository;
  let blobStore: LocalFsBlobStore;
  let ia: ReturnType<typeof fakeArchive>;
  let alice: string;
  let bob: string;
  const roots: string[] = [];
  const KEYS = 'AKEY:ASECRET';

  const call = (method: 'GET' | 'POST', url: string, body?: unknown, signed = true) =>
    app.inject({
      method, url,
      headers: {
        ...(signed ? { [INTERNAL_CALL_HEADER]: signInternalCall('push-items', SECRET, Date.now(), internalCallBinding(method, url, body)) } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
  const put = async (identifier: string, filename: string, bytes: Buffer, source: 'original' | 'derivative' = 'original') => {
    const sealed = await blobStore.put(Readable.from([bytes]));
    await repo.putFileRevision({ identifier, filename, source, sha256: sealed.sha256, md5: sealed.md5, sha1: sealed.sha1, size: BigInt(sealed.size) });
  };
  const giveKeys = (userId: string, secret = 'ASECRET') =>
    prisma.archiveOrgAccount.create({ data: { userId, accessKey: 'AKEY', secretSealed: sealSecret(secret, SECRET, ARCHIVE_ORG_KEYS_PURPOSE) } });
  const lastJob = async () => (await call('GET', `/internal/push-items/jobs?userId=${alice}&identifier=my-zine`)).json().jobs[0];

  async function start(fake = fakeArchive({ keys: KEYS })) {
    ia = fake;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-pushjobs-'));
    roots.push(dir);
    blobStore = new LocalFsBlobStore(dir);
    repo = new PrismaItemRepository(prisma);
    const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
    runner = new ItemPushRunner({ prisma, repo, blobStore, authSecret: SECRET, log: silent, fetchImpl: ia.fetchImpl, sleep: async () => undefined });
    app = buildServer(loadConfig(env), { blobStore, repo, keypairVerifier: new InMemoryKeypairVerifier(), pushJobs: { prisma, runner } });
    runner.kick = () => undefined;
    await repo.ensureItem({
      identifier: 'my-zine', mediatype: 'texts', createdById: alice, visibility: 'public',
      metadata: { title: ['My Zine №1'], subject: ['zines', 'diskmag'], description: ['line one\nline two'] }, createIfAbsent: true,
    });
    await put('my-zine', 'zine.pdf', Buffer.from('%PDF the zine'));
    await put('my-zine', 'extras/cover art.png', Buffer.from('png bytes'));
    await put('my-zine', 'zine_thumb.jpg', Buffer.from('made here'), 'derivative');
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
      'TRUNCATE items.item, items.item_file, items.file_revision, items.metadata_field, items.derive_task, items.takedown, ' +
        'items.quota, items.audit_log, items.item_push_job, items.archive_org_account, auth."user" RESTART IDENTITY CASCADE;',
    );
    alice = (await prisma.user.create({ data: { name: 'alice', email: 'alice@x.test', role: 'uploader' } })).id;
    bob = (await prisma.user.create({ data: { name: 'bob', email: 'bob@x.test', role: 'uploader' } })).id;
    await start();
  });

  it('answers nothing without the web app\'s signature, or with one made for another request', async () => {
    expect((await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice }, false)).statusCode).toBe(404);
    const reused = await app.inject({
      method: 'POST', url: '/internal/push-items/jobs',
      headers: {
        [INTERNAL_CALL_HEADER]: signInternalCall('push-items', SECRET, Date.now(), internalCallBinding('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: bob })),
        'content-type': 'application/json',
      },
      payload: JSON.stringify({ identifier: 'my-zine', userId: alice }),
    });
    expect(reused.statusCode).toBe(404);
  });

  it('only the owner, only with keys, only a public item', async () => {
    expect((await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice })).json().error).toMatch(/archive\.org keys/);
    await giveKeys(alice);
    await giveKeys(bob);
    expect((await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: bob })).statusCode).toBe(404);
    await repo.ensureItem({ identifier: 'my-zine', visibility: 'unlisted', createIfAbsent: false });
    expect((await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice })).json().error).toMatch(/Only public items/);
    expect(ia.seen).toHaveLength(0);
  });

  it('sends a new item: original files with checksums, the description once, derive after the last file', async () => {
    await giveKeys(alice);
    expect((await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice })).statusCode).toBe(201);
    expect((await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice })).json().error).toMatch(/already being sent/);
    await runner.drain();
    const job = await lastJob();
    expect(job).toMatchObject({ status: 'done', filesTotal: 2, filesDone: 2, filesFailed: 0 });
    expect(job.note).toMatch(/preparing the new item/);
    const there = ia.items.get('my-zine')!;
    expect([...there.files.keys()].sort()).toEqual(['extras/cover art.png', 'zine.pdf']); // not the file derived here
    expect(there.files.get('zine.pdf')!.bytes.toString()).toBe('%PDF the zine');
    expect(there.metadata).toMatchObject({
      mediatype: 'texts', collection: 'opensource', title: 'My Zine №1', subject: ['zines', 'diskmag'], description: 'line one\nline two',
    });
    const puts = ia.seen.filter((s) => s.method === 'PUT');
    expect(puts.map((p) => p.headers['x-archive-queue-derive'])).toEqual(['0', '1']);
    expect(puts.every((p) => p.host === 's3.us.archive.org' && p.headers['x-archive-keep-old-version'] === '1')).toBe(true);
    // the keys went only to archive.org, and are in no stored row or note
    expect((await prisma.itemPushJob.findMany()).map((j) => j.note).join(' ')).not.toMatch(/ASECRET/);
    expect((await prisma.archiveOrgAccount.findFirst())!.secretSealed).not.toMatch(/ASECRET/);
  });

  it('sending again sends only what changed, updates the description, and removes nothing unasked', async () => {
    await giveKeys(alice);
    await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice });
    await runner.drain();
    ia.items.get('my-zine')!.files.set('old-scan.pdf', { bytes: Buffer.from('old'), source: 'original' });
    ia.items.get('my-zine')!.files.set('my-zine_meta.xml', { bytes: Buffer.from('<x/>'), source: 'original', format: 'Metadata' });
    ia.items.get('my-zine')!.files.set('zine_djvu.txt', { bytes: Buffer.from('ocr'), source: 'derivative' });
    await put('my-zine', 'zine.pdf', Buffer.from('%PDF the zine, corrected'));
    await repo.ensureItem({ identifier: 'my-zine', metadata: { title: ['My Zine №1 (fixed)'] }, createIfAbsent: false });
    ia.seen.length = 0;

    await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice });
    await runner.drain();
    expect(await lastJob()).toMatchObject({ status: 'done', filesTotal: 2, filesDone: 2, filesRemoved: 0 });
    expect(ia.seen.filter((s) => s.method === 'PUT').map((s) => s.path)).toEqual(['/my-zine/zine.pdf']);
    expect(ia.seen.filter((s) => s.method === 'DELETE')).toHaveLength(0);
    expect(ia.items.get('my-zine')!.metadata.title).toBe('My Zine №1 (fixed)');
    expect(ia.items.get('my-zine')!.files.has('old-scan.pdf')).toBe(true);

    // asked to remove extras: only the file a person uploaded goes, not archive.org's own
    ia.seen.length = 0;
    await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice, removeExtra: true });
    await runner.drain();
    expect(await lastJob()).toMatchObject({ status: 'done', filesRemoved: 1 });
    expect(ia.seen.filter((s) => s.method === 'DELETE').map((s) => s.path)).toEqual(['/my-zine/old-scan.pdf']);
    expect([...ia.items.get('my-zine')!.files.keys()].sort()).toEqual(['extras/cover art.png', 'my-zine_meta.xml', 'zine.pdf', 'zine_djvu.txt']);
  });

  it('wrong keys: says so, sends nothing more, and keeps the keys out of the note', async () => {
    await giveKeys(alice, 'WRONG');
    await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice });
    await runner.drain();
    const job = await lastJob();
    expect(job.status).toBe('failed');
    expect(job.note).toMatch(/archive\.org refused/);
    expect(job.note).not.toMatch(/WRONG|AKEY/);
    expect(ia.seen.filter((s) => s.method === 'PUT')).toHaveLength(1);
    expect(ia.items.size).toBe(0);
  });

  it('waits and tries again when archive.org is busy, and follows a redirect to one of its own machines', async () => {
    await start(fakeArchive({ keys: KEYS, busyOnce: true, redirectTo: 'https://ia800.us.archive.org' }));
    await giveKeys(alice);
    await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice });
    await runner.drain();
    expect(await lastJob()).toMatchObject({ status: 'done', filesDone: 2 });
    expect(ia.items.get('my-zine')!.files.get('zine.pdf')!.bytes.toString()).toBe('%PDF the zine');
  });

  it('never follows a redirect away from archive.org with the keys', async () => {
    await start(fakeArchive({ keys: KEYS, redirectTo: 'https://evil.example' }));
    await giveKeys(alice);
    await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice });
    await runner.drain();
    expect((await lastJob()).status).toBe('failed');
    expect(ia.seen.some((s) => s.host === 'evil.example')).toBe(false);
  });

  it('an item made private while it waited is not sent', async () => {
    await giveKeys(alice);
    await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice });
    await repo.ensureItem({ identifier: 'my-zine', visibility: 'private', createIfAbsent: false });
    await runner.drain();
    expect((await lastJob()).note).toMatch(/no longer public/);
    expect(ia.seen).toHaveLength(0);
  });

  it('files locked here stay here, and a members-only item is not sent at all', async () => {
    await giveKeys(alice);
    await repo.ensureItem({ identifier: 'my-zine', metadata: { [LOCKED_FILE_KEY]: ['zine.pdf'] }, createIfAbsent: false });
    // Text made from the locked file (and the `zine_thumb.jpg` every test here starts with) stays too.
    await put('my-zine', '__ia_fulltext.txt', Buffer.from('the words of the zine'), 'derivative');
    await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice });
    await runner.drain();
    expect([...ia.items.get('my-zine')!.files.keys()]).toEqual(['extras/cover art.png']);
    expect(JSON.stringify(ia.items.get('my-zine')!.metadata)).not.toContain('zine.pdf');
    await repo.ensureItem({ identifier: 'my-zine', metadata: { [ACCESS_RESTRICTED_KEY]: ['true'] }, createIfAbsent: false });
    expect((await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice })).json().error).toMatch(/limited to signed-in members/);
  });

  it('made private part-way: stops before the next file; a failed upload means nothing is removed', async () => {
    await giveKeys(alice);
    const real = ia.fetchImpl;
    let puts = 0;
    (runner as unknown as { deps: { fetchImpl: typeof fetch } }).deps.fetchImpl = (async (u: string, init: RequestInit = {}) => {
      const res = await real(u, init);
      if (init.method === 'PUT' && ++puts === 1) await repo.ensureItem({ identifier: 'my-zine', visibility: 'private', createIfAbsent: false });
      return res;
    }) as unknown as typeof fetch;
    await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice });
    await runner.drain();
    const job = await lastJob();
    expect(job.status).toBe('failed');
    expect(job.note).toMatch(/no longer public/);
    expect(ia.items.get('my-zine')!.files.size).toBe(1);

    // second half: an upload fails -> extras are left alone
    await repo.ensureItem({ identifier: 'my-zine', visibility: 'public', createIfAbsent: false });
    ia.items.get('my-zine')!.files.set('old-scan.pdf', { bytes: Buffer.from('old'), source: 'original' });
    (runner as unknown as { deps: { fetchImpl: typeof fetch } }).deps.fetchImpl = (async (u: string, init: RequestInit = {}) =>
      init.method === 'PUT' ? new Response('<Error><Message>no LOW AKEY:ASECRET here</Message></Error>', { status: 400 }) : real(u, init)) as unknown as typeof fetch;
    await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice, removeExtra: true });
    await runner.drain();
    const second = await lastJob();
    expect(second).toMatchObject({ status: 'failed', filesRemoved: 0 });
    expect(second.note).not.toMatch(/ASECRET|AKEY/);
    expect(ia.items.get('my-zine')!.files.has('old-scan.pdf')).toBe(true);
  });

  it('stopping a waiting job; someone else cannot stop it', async () => {
    await giveKeys(alice);
    const id = (await call('POST', '/internal/push-items/jobs', { identifier: 'my-zine', userId: alice })).json().job.id;
    expect((await call('POST', `/internal/push-items/jobs/${id}/cancel`, { userId: bob })).statusCode).toBe(404);
    expect((await call('POST', `/internal/push-items/jobs/${id}/cancel`, { userId: alice })).json().job.status).toBe('canceled');
    await runner.drain();
    expect(ia.seen).toHaveLength(0);
  });
});
