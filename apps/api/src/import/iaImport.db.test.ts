import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@ia-foss/db';
import { LocalFsBlobStore } from '../storage/blobStore.js';
import { PrismaItemRepository } from '../repo/prisma.js';
import { fetchIaMetadata, planImport, runImport } from './iaImport.js';

/**
 * DB-backed `runImport` suite (CONTRACT §6): the archive.org importer landing files through the real
 * PrismaItemRepository + a temp blob store, with a FAKE in-memory fetch (NO real file bytes). Proves
 * that imported files persist with the correct `source`, md5 is verified, 429 → Retry-After backoff is
 * honored, and dryRun writes nothing to Postgres.
 *
 * Gated on `ITEMS_TEST_DATABASE_URL` exactly like the other `*.db.test.ts` suites: unset ⇒ skipped so
 * the default run stays green; set ⇒ a hard guard refuses any DB not ending in `_test`, and each test
 * starts from a truncated schema.
 *
 * Run (inside the project's dev container):
 *   ITEMS_TEST_DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items_test" \
 *     pnpm exec vitest run src/import/iaImport.db.test.ts
 */

const TEST_DB_URL = process.env.ITEMS_TEST_DATABASE_URL;

if (TEST_DB_URL) {
  const name = new URL(TEST_DB_URL).pathname.replace(/^\//, '').replace(/\?.*$/, '');
  if (!name.endsWith('_test')) {
    throw new Error(
      `Refusing to run destructive DB tests against "${name}": the database name must end in _test.`,
    );
  }
}

const describeDb = TEST_DB_URL ? describe : describe.skip;

const md5 = (b: Buffer): string => createHash('md5').update(b).digest('hex');
const sha1 = (b: Buffer): string => createHash('sha1').update(b).digest('hex');
const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const noSleep = async (): Promise<void> => undefined;

interface SynthFile {
  name: string;
  bytes: Buffer;
  source: 'original' | 'derivative';
  advertisedMd5?: string;
  format?: string;
  /** Anything else archive.org says about the file (mtime, title, track, ...), sent as it is. */
  extra?: Record<string, unknown>;
}

/** A fake archive.org serving one item's /metadata + /download, with an optional 429-once rule. */
function fakeArchive(
  identifier: string,
  mediatype: string,
  files: SynthFile[],
  downloadStatus?: (name: string, attempt: number) => { status: number; retryAfter?: string },
): { fetch: typeof fetch; attempts: () => Record<string, number> } {
  const attempts: Record<string, number> = {};
  const fetchFn = (async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    if (url.pathname === `/metadata/${identifier}`) {
      return new Response(
        JSON.stringify({
          metadata: { identifier, mediatype, title: 'Synth', subject: ['x', 'y'] },
          files: files.map((f) => ({
            name: f.name,
            source: f.source,
            size: String(f.bytes.length),
            md5: f.advertisedMd5 ?? md5(f.bytes),
            sha1: sha1(f.bytes),
            ...(f.format ? { format: f.format } : {}),
            ...(f.extra ?? {}),
          })),
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    }
    const prefix = `/download/${identifier}/`;
    if (url.pathname.startsWith(prefix)) {
      const name = decodeURIComponent(url.pathname.slice(prefix.length));
      attempts[name] = (attempts[name] ?? 0) + 1;
      const f = files.find((x) => x.name === name);
      if (!f) return new Response('nf', { status: 404 });
      const d = downloadStatus?.(name, attempts[name]);
      if (d && d.status !== 200) {
        const headers: Record<string, string> = {};
        if (d.retryAfter != null) headers['retry-after'] = d.retryAfter;
        return new Response('retry', { status: d.status, headers });
      }
      return new Response(f.bytes);
    }
    return new Response('nf', { status: 404 });
  }) as unknown as typeof fetch;
  return { fetch: fetchFn, attempts: () => attempts };
}

describeDb('runImport against the TEST DB repo (CONTRACT §6)', () => {
  let prisma: PrismaClient;
  let repo: PrismaItemRepository;
  const blobRoots: string[] = [];

  async function freshBlobStore(): Promise<LocalFsBlobStore> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-iaimport-db-'));
    blobRoots.push(dir);
    return new LocalFsBlobStore(dir);
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await prisma.$connect();
    repo = new PrismaItemRepository(prisma);
  });

  afterAll(async () => {
    await prisma.$disconnect();
    for (const r of blobRoots) await fs.rm(r, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE items.item, items.item_file, items.file_revision, items.metadata_field, ' +
        'items.derive_task, items.takedown, items.quota, items.audit_log RESTART IDENTITY CASCADE;',
    );
  });

  it('lands files in Postgres with the correct source + verified digests', async () => {
    const a = Buffer.from('original payload\n');
    const b = Buffer.from('<deriv/>\n');
    const remote = fakeArchive('db-synth', 'texts', [
      { name: 'orig.txt', bytes: a, source: 'original', format: 'Text' },
      { name: 'deriv.xml', bytes: b, source: 'derivative' },
    ]);
    const blobStore = await freshBlobStore();

    const iaMeta = await fetchIaMetadata('db-synth', { fetchImpl: remote.fetch });
    const result = await runImport(planImport(iaMeta), { repo, blobStore }, { fetchImpl: remote.fetch, sleep: noSleep });

    expect(result.filesImported).toBe(2);
    expect(result.filesRejected).toBe(0);

    // Read straight from the DB: both revisions exist with the preserved source + computed digests.
    const item = await repo.getItem('db-synth');
    expect(item).not.toBeNull();
    expect(item!.mediatype).toBe('texts');
    const orig = item!.files.get('orig.txt')!.currentRevision!;
    expect(orig.source).toBe('original');
    expect(orig.md5).toBe(md5(a));
    expect(orig.sha256).toBe(sha256(a));
    expect(item!.files.get('deriv.xml')!.currentRevision!.source).toBe('derivative');

    // item_size recomputed from the current revisions (CONTRACT §6.1).
    const row = await prisma.item.findUniqueOrThrow({ where: { identifier: 'db-synth' } });
    expect(row.itemSize).toBe(BigInt(a.length + b.length));

    // Provenance metadata persisted.
    const src = await prisma.metadataField.findFirst({
      where: { item: { identifier: 'db-synth' }, key: 'x-archive-source' },
    });
    expect(src?.value).toBe('https://archive.org');
  });

  it('rejects an md5 mismatch — no file_revision row is written', async () => {
    const bytes = Buffer.from('real bytes');
    const remote = fakeArchive('db-tampered', 'data', [
      { name: 'p.bin', bytes, source: 'original', advertisedMd5: 'a'.repeat(32) },
    ]);
    const blobStore = await freshBlobStore();

    const iaMeta = await fetchIaMetadata('db-tampered', { fetchImpl: remote.fetch });
    const result = await runImport(planImport(iaMeta), { repo, blobStore }, { fetchImpl: remote.fetch, sleep: noSleep });

    expect(result.filesRejected).toBe(1);
    expect(result.filesImported).toBe(0);
    // The item exists (ensureItem ran) but the rejected file has no revision in the DB.
    const revisions = await prisma.fileRevision.count({ where: { item: { identifier: 'db-tampered' } } });
    expect(revisions).toBe(0);
  });

  it('honors a 429 Retry-After then persists the file', async () => {
    const bytes = Buffer.from('served after a 429');
    const remote = fakeArchive(
      'db-slow',
      'data',
      [{ name: 'f.bin', bytes, source: 'original' }],
      (_n, attempt) => (attempt < 2 ? { status: 429, retryAfter: '2' } : { status: 200 }),
    );
    const blobStore = await freshBlobStore();
    const sleeps: number[] = [];

    const iaMeta = await fetchIaMetadata('db-slow', { fetchImpl: remote.fetch });
    const result = await runImport(
      planImport(iaMeta),
      { repo, blobStore },
      { fetchImpl: remote.fetch, sleep: async (ms) => void sleeps.push(ms), maxRetries: 4 },
    );

    expect(result.filesImported).toBe(1);
    expect(remote.attempts()['f.bin']).toBe(2);
    expect(sleeps).toContain(2000);
    expect((await repo.getItem('db-slow'))!.files.get('f.bin')!.currentRevision!.sha256).toBe(sha256(bytes));
  });

  it('dryRun writes NOTHING to Postgres', async () => {
    const bytes = Buffer.from('never written');
    const remote = fakeArchive('db-dry', 'texts', [{ name: 'a.txt', bytes, source: 'original' }]);
    const blobStore = await freshBlobStore();

    const iaMeta = await fetchIaMetadata('db-dry', { fetchImpl: remote.fetch });
    const result = await runImport(planImport(iaMeta), { repo, blobStore }, { dryRun: true, fetchImpl: remote.fetch });

    expect(result.dryRun).toBe(true);
    expect(result.files.every((f) => f.status === 'planned')).toBe(true);
    // No item row at all.
    expect(await prisma.item.findUnique({ where: { identifier: 'db-dry' } })).toBeNull();
    expect(await blobStore.stat(sha256(bytes))).toBeNull();
  });

  it('importing an item again fills in the dates and track details an older import left out', async () => {
    const one = Buffer.from('track one');
    const png = Buffer.from('waveform');
    const blobStore = await freshBlobStore();
    // What an older import left: revisions with the right bytes, no date, no details.
    const before = fakeArchive('db-repair', 'audio', [
      { name: '01.mp3', bytes: one, source: 'original' },
      { name: '01.png', bytes: png, source: 'derivative' },
    ]);
    await runImport(planImport(await fetchIaMetadata('db-repair', { fetchImpl: before.fetch })), { repo, blobStore }, {
      fetchImpl: before.fetch,
      sleep: noSleep,
    });
    const rowsBefore = await prisma.fileRevision.findMany({ where: { item: { identifier: 'db-repair' } } });
    expect(rowsBefore.map((r) => [r.mtime, r.fileMeta])).toEqual([[null, null], [null, null]]);

    const after = fakeArchive('db-repair', 'audio', [
      {
        name: '01.mp3',
        bytes: one,
        source: 'original',
        extra: { mtime: '1701561600', title: 'Track One', track: '1', length: '61.5', name2: 'x', private: 'true', album: 'A'.repeat(4000) },
      },
      { name: '01.png', bytes: png, source: 'derivative', extra: { mtime: '1701561601', original: '01.mp3' } },
    ]);
    const second = await runImport(planImport(await fetchIaMetadata('db-repair', { fetchImpl: after.fetch })), { repo, blobStore }, {
      fetchImpl: after.fetch,
      sleep: noSleep,
    });
    expect(second.files.map((f) => f.status)).toEqual(['skipped', 'skipped']);
    expect(after.attempts()).toEqual({}); // nothing downloaded again

    const item = (await repo.getItem('db-repair'))!;
    const mp3 = item.files.get('01.mp3')!;
    expect(mp3.revisions).toHaveLength(1);
    expect(mp3.currentRevision!.id).toBe(rowsBefore.find((r) => r.md5 === md5(one))!.id);
    expect(mp3.currentRevision!.mtime).toEqual(new Date('2023-12-03T00:00:00Z'));
    expect(mp3.currentRevision!.fileMeta).toEqual({ title: 'Track One', track: '1', length: '61.5', album: 'A'.repeat(500) });
    expect(item.files.get('01.png')!.currentRevision!.fileMeta).toEqual({ original: '01.mp3' });
    expect(item.files.get('01.png')!.currentRevision!.mtime).toEqual(new Date(1701561601 * 1000));
  });
});
