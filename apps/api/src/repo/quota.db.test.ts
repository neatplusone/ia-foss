import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '@ia-foss/core';
import { PrismaClient } from '@ia-foss/db';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';
import { PrismaItemRepository } from './prisma.js';
import { QuotaExceededError } from './types.js';

/**
 * DB-backed quota suite (addendum §SESSION-04). Proves the STAGED RESERVATION under real Postgres
 * row locks: committed/reserved accounting, dedup-/overwrite-aware charging, fail-closed commit
 * re-check, delete reconciliation, and the concurrency guarantee that two uploads cannot both pass
 * and jointly exceed the cap. Gated on `ITEMS_TEST_DATABASE_URL` exactly like `prisma.db.test.ts`.
 *
 * Run (inside the project's dev container):
 *   ITEMS_TEST_DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items_test" \
 *     DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items" \
 *     pnpm exec vitest run src/repo/quota.db.test.ts
 */

const TEST_DB_URL = process.env.ITEMS_TEST_DATABASE_URL;
if (TEST_DB_URL) {
  const name = new URL(TEST_DB_URL).pathname.replace(/^\//, '').replace(/\?.*$/, '');
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing destructive DB tests against "${name}": name must end in _test.`);
  }
}
const describeDb = TEST_DB_URL ? describe : describe.skip;

const base = {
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

const roots: string[] = [];

describeDb('PrismaItemRepository storage quota (addendum §SESSION-04)', () => {
  let prisma: PrismaClient;
  let repo: PrismaItemRepository;
  let userId: string;

  beforeAll(async () => {
    // Bump the pool so the parallel-upload tests (concurrent short transactions contending the
    // quota row) never starve for a connection and time out.
    const url = new URL(TEST_DB_URL!);
    if (!url.searchParams.has('connection_limit')) url.searchParams.set('connection_limit', '20');
    prisma = new PrismaClient({ datasources: { db: { url: url.toString() } } });
    await prisma.$connect();
    repo = new PrismaItemRepository(prisma);
  });

  afterAll(async () => {
    await prisma.$disconnect();
    for (const r of roots) await fs.rm(r, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE auth."user", items.item, items.item_file, items.file_revision, ' +
        'items.metadata_field, items.derive_task, items.takedown, items.quota, items.audit_log ' +
        'RESTART IDENTITY CASCADE;',
    );
    const u = await prisma.user.create({
      data: { name: 'Owner', email: 'owner@example.org', emailVerified: true },
    });
    userId = u.id;
  });

  /** Mimic the ias3 route's reserve → commit → release-on-failure flow against the repo directly. */
  async function upload(
    identifier: string,
    filename: string,
    size: number,
    cap: number,
    declared: number | null = size,
  ): Promise<'ok' | 'quota'> {
    const item = await repo.getItem(identifier);
    const currentRevisionSize = item?.files.get(filename)?.currentRevision?.size ?? 0n;
    const reservation = await repo.reserveStorage({
      userId,
      cap,
      maxUploadBytes: 0,
      currentRevisionSize,
      declaredSize: declared === null ? null : BigInt(declared),
    });
    if (!reservation.ok) return 'quota';
    try {
      await repo.putFileRevision({
        identifier,
        filename,
        sha256: `sha-${identifier}-${filename}-${size}`,
        md5: 'm',
        sha1: 's',
        size: BigInt(size),
        quota: { userId, cap, reservedCharge: reservation.charge },
      });
      return 'ok';
    } catch (err) {
      await repo.releaseStorageReservation(userId, reservation.charge);
      if (err instanceof QuotaExceededError) return 'quota';
      throw err;
    }
  }

  async function ensureOwned(identifier: string): Promise<void> {
    await repo.ensureItem({
      identifier,
      mediatype: 'data',
      visibility: 'public',
      createdById: userId,
      createIfAbsent: true,
    });
  }

  async function quotaRow() {
    return prisma.quota.findUnique({ where: { userId } });
  }

  it('reserves, commits, and keeps storageBytes == Σ itemSize; reservedBytes returns to 0', async () => {
    await ensureOwned('a');
    expect(await upload('a', 'f1', 40, 100)).toBe('ok');
    expect(await upload('a', 'f2', 50, 100)).toBe('ok');
    const q = await quotaRow();
    expect(q?.storageBytes).toBe(90n);
    expect(q?.reservedBytes).toBe(0n);
    const item = await prisma.item.findUniqueOrThrow({ where: { identifier: 'a' } });
    expect(item.itemSize).toBe(90n);
  });

  it('rejects at RESERVE when the declared size would exceed the cap — no revision, no leak', async () => {
    await ensureOwned('a');
    await upload('a', 'f1', 80, 100); // usage 80
    expect(await upload('a', 'big', 30, 100)).toBe('quota'); // 80 + 30 > 100
    const q = await quotaRow();
    expect(q?.storageBytes).toBe(80n);
    expect(q?.reservedBytes).toBe(0n);
    // The over-quota file was never recorded.
    const item = await repo.getItem('a');
    expect(item?.files.has('big')).toBe(false);
  });

  it('fails CLOSED at COMMIT when the actual size exceeds the reservation (under-declared length)', async () => {
    await ensureOwned('a');
    await upload('a', 'f1', 80, 100); // usage 80
    // Reserve for a declared 10 (fits: 80+10=90), but the ACTUAL sealed size is 50 → 80+50=130 > 100.
    const reservation = await repo.reserveStorage({
      userId,
      cap: 100,
      maxUploadBytes: 0,
      currentRevisionSize: 0n,
      declaredSize: 10n,
    });
    expect(reservation.ok).toBe(true);
    await expect(
      repo.putFileRevision({
        identifier: 'a',
        filename: 'liar',
        sha256: 'sha-liar',
        md5: 'm',
        sha1: 's',
        size: 50n,
        quota: { userId, cap: 100, reservedCharge: reservation.charge },
      }),
    ).rejects.toBeInstanceOf(QuotaExceededError);
    // Rolled back: no revision committed, the quota row NOT inflated. Release the stale reservation.
    await repo.releaseStorageReservation(userId, reservation.charge);
    const q = await quotaRow();
    expect(q?.storageBytes).toBe(80n);
    expect(q?.reservedBytes).toBe(0n);
    expect((await repo.getItem('a'))?.files.has('liar')).toBe(false);
  });

  it('charges only the GROWTH on an overwrite and frees bytes on a shrink', async () => {
    await ensureOwned('a');
    await upload('a', 'f', 100, 1000);
    expect((await quotaRow())?.storageBytes).toBe(100n);
    await upload('a', 'f', 250, 1000); // +150
    expect((await quotaRow())?.storageBytes).toBe(250n);
    await upload('a', 'f', 30, 1000); // shrink → recompute down
    expect((await quotaRow())?.storageBytes).toBe(30n);
  });

  it('reconciles the quota cache when a file is deleted', async () => {
    await ensureOwned('a');
    await upload('a', 'f1', 60, 1000);
    await upload('a', 'f2', 40, 1000);
    expect((await quotaRow())?.storageBytes).toBe(100n);
    await repo.deleteFile('a', 'f1', false);
    expect((await quotaRow())?.storageBytes).toBe(40n);
  });

  it('release returns reservedBytes to 0 and never goes negative on a double release', async () => {
    const r = await repo.reserveStorage({
      userId,
      cap: 100,
      maxUploadBytes: 0,
      currentRevisionSize: 0n,
      declaredSize: 30n,
    });
    expect((await quotaRow())?.reservedBytes).toBe(30n);
    await repo.releaseStorageReservation(userId, r.charge);
    await repo.releaseStorageReservation(userId, r.charge); // double release
    expect((await quotaRow())?.reservedBytes).toBe(0n);
  });

  it('concurrent releases decrement ATOMICALLY — no lost update (review #2)', async () => {
    // Stage 300 reserved bytes, then release 20 ten times CONCURRENTLY. A read-then-write release is
    // a lost-update race under contention (two releases read the same value, both write their own),
    // orphaning reserved bytes that then permanently deny the owner. The single atomic
    // `SET reservedBytes = GREATEST(0, reservedBytes - charge)` composes exactly.
    const r = await repo.reserveStorage({
      userId,
      cap: 100_000,
      maxUploadBytes: 0,
      currentRevisionSize: 0n,
      declaredSize: 300n,
    });
    expect(r.charge).toBe(300n);
    expect((await quotaRow())?.reservedBytes).toBe(300n);
    await Promise.all(
      Array.from({ length: 10 }, () => repo.releaseStorageReservation(userId, 20n)),
    );
    // 300 − 10×20 == 100, EXACTLY (a lost update would leave it higher).
    expect((await quotaRow())?.reservedBytes).toBe(100n);
  });

  describe('concurrency — two uploads cannot both pass and jointly exceed the cap', () => {
    it('jointly-exceeding pair: exactly ONE succeeds, cap never exceeded', async () => {
      await ensureOwned('a');
      // cap 100, two 60-byte uploads to different files: 60 + 60 = 120 > 100.
      const results = await Promise.all([
        upload('a', 'x', 60, 100),
        upload('a', 'y', 60, 100),
      ]);
      const oks = results.filter((r) => r === 'ok').length;
      expect(oks).toBe(1);
      const q = await quotaRow();
      expect(q?.storageBytes).toBe(60n);
      expect(q?.storageBytes! <= 100n).toBe(true);
      expect(q?.reservedBytes).toBe(0n);
    });

    it('a pair that fits together both succeed (40 + 50 ≤ 100)', async () => {
      await ensureOwned('a');
      const results = await Promise.all([
        upload('a', 'x', 40, 100),
        upload('a', 'y', 50, 100),
      ]);
      expect(results).toEqual(['ok', 'ok']);
      const q = await quotaRow();
      expect(q?.storageBytes).toBe(90n);
      expect(q?.reservedBytes).toBe(0n);
    });

    it('holds across many parallel small uploads: committed == admitted, cap respected', async () => {
      await ensureOwned('a');
      // cap 100, six parallel 30-byte uploads → at most 3 can fit (90 ≤ 100), the rest rejected.
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) => upload('a', `f${i}`, 30, 100)),
      );
      const oks = results.filter((r) => r === 'ok').length;
      expect(oks).toBe(3);
      const q = await quotaRow();
      expect(q?.storageBytes).toBe(90n);
      expect(q?.reservedBytes).toBe(0n);
    });

    it('concurrent DELETE + PUT leave the quota cache == Σ itemSize (review #3)', async () => {
      // The delete's reconcile recomputes Σ itemSize into the cache reserveStorage later trusts. Its
      // SUM must be a snapshot taken AFTER the quota-row lock is granted (post the racing PUT's
      // commit), never a stale pre-PUT snapshot that would write a too-low cache. Repeated rounds
      // exercise both lock-acquisition orders; the invariant cache == live Σ must hold every time.
      const cap = 1_000_000;
      for (let round = 0; round < 8; round++) {
        const del = `del-${round}`;
        const grow = `grow-${round}`;
        await ensureOwned(del);
        await ensureOwned(grow);
        await upload(del, 'f', 60, cap); // del item: 60
        await upload(grow, 'g1', 20, cap); // grow item: 20
        // Race: free del's 60 while growing `grow` by 50.
        await Promise.all([repo.deleteFile(del, 'f', false), upload(grow, 'g2', 50, cap)]);

        const live =
          (
            await prisma.item.aggregate({
              where: { createdById: userId },
              _sum: { itemSize: true },
            })
          )._sum.itemSize ?? 0n;
        const cached = (await quotaRow())?.storageBytes ?? 0n;
        expect(cached).toBe(live); // a stale delete-reconcile would clobber this to live − 50
      }
    });
  });

  describe('through the ias3 HTTP route (real reserve/commit orchestration)', () => {
    const ACCESS = 'CONCACCESS';
    const SECRET = 'CONCSECRET';
    const AUTH = `LOW ${ACCESS}:${SECRET}`;

    async function serverWithDb(): Promise<FastifyInstance> {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-quota-db-'));
      roots.push(dir);
      const verifier = new InMemoryKeypairVerifier();
      verifier.addKey(ACCESS, SECRET, { userId, role: 'uploader', emailVerified: true, scopes: ['upload'] });
      return buildServer(loadConfig({ ...base, IA_QUOTA_STORAGE_BYTES: '100' }), {
        repo,
        blobStore: new LocalFsBlobStore(dir),
        keypairVerifier: verifier,
      });
    }

    function putReq(app: FastifyInstance, file: string, payload: Buffer) {
      return app.inject({
        method: 'PUT',
        url: `/citem/${file}`,
        headers: {
          authorization: AUTH,
          'content-type': 'application/octet-stream',
          'x-archive-auto-make-bucket': '1',
        },
        payload,
      });
    }

    it('two concurrent over-cap PUTs: one 200, one 403 QuotaExceeded, cap respected', async () => {
      const app = await serverWithDb();
      await putReq(app, 'seed', Buffer.alloc(1, 1)); // create the item owned by userId

      const [a, b] = await Promise.all([
        putReq(app, 'x', Buffer.alloc(70, 1)),
        putReq(app, 'y', Buffer.alloc(70, 2)),
      ]);
      const codes = [a.statusCode, b.statusCode].sort();
      expect(codes).toEqual([200, 403]);
      const rejected = [a, b].find((r) => r.statusCode === 403)!;
      expect(rejected.body).toContain('<Code>QuotaExceeded</Code>');

      const q = await quotaRow();
      expect(q?.storageBytes! <= 100n).toBe(true);
      expect(q?.reservedBytes).toBe(0n);
    });
  });
});
