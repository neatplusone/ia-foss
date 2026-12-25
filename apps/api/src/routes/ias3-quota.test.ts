import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, storageKeys } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';

/**
 * ias3 PUT quota + email-verified gating (slice f, addendum §SESSION-04), route-level with the
 * in-memory doubles. The real-DB concurrency/reservation correctness lives in
 * `repo/quota.db.test.ts`; this file pins the wire shapes (error codes/status) and the owner-charge
 * accounting through the HTTP surface.
 */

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

const ACCESS = 'USERACCESS';
const SECRET = 'USERSECRET';
const AUTH = `LOW ${ACCESS}:${SECRET}`;
const USER = 'user-1';

const roots: string[] = [];

/** A server whose single keypair owns its uploads as USER, with quota caps from `env`. */
async function harness(
  env: Record<string, string> = {},
  keyExtra: { emailVerified?: boolean } = { emailVerified: true },
): Promise<{ app: FastifyInstance; blobStore: LocalFsBlobStore; repo: InMemoryItemRepository }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-quota-test-'));
  roots.push(dir);
  const blobStore = new LocalFsBlobStore(dir);
  const repo = new InMemoryItemRepository();
  const verifier = new InMemoryKeypairVerifier();
  verifier.addKey(ACCESS, SECRET, {
    userId: USER,
    role: 'uploader',
    scopes: ['upload'],
    ...keyExtra,
  });
  const app = buildServer(loadConfig({ ...base, ...env }), { blobStore, repo, keypairVerifier: verifier });
  return { app, blobStore, repo };
}

afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

const sha256hex = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function put(app: FastifyInstance, item: string, file: string, payload: Buffer, auth = AUTH) {
  return app.inject({
    method: 'PUT',
    url: `/${item}/${file}`,
    headers: {
      authorization: auth,
      'content-type': 'application/octet-stream',
      'x-archive-auto-make-bucket': '1',
    },
    payload,
  });
}

describe('ias3 storage quota (maxStorageBytesPerUser, addendum §SESSION-04)', () => {
  it('admits uploads up to exactly the cap and charges the item OWNER', async () => {
    const { app, repo } = await harness({ IA_QUOTA_STORAGE_BYTES: '100' });

    expect((await put(app, 'itm', 'a.bin', Buffer.alloc(40, 1))).statusCode).toBe(200);
    expect((await repo.getUserStorage(USER)).committedBytes).toBe(40n);

    // 40 + 60 == 100: fits exactly.
    expect((await put(app, 'itm', 'b.bin', Buffer.alloc(60, 2))).statusCode).toBe(200);
    expect((await repo.getUserStorage(USER)).committedBytes).toBe(100n);
  });

  it('rejects an upload that would exceed the cap with 403 QuotaExceeded (not 500) and no orphan', async () => {
    const { app, blobStore, repo } = await harness({ IA_QUOTA_STORAGE_BYTES: '100' });
    await put(app, 'itm', 'a.bin', Buffer.alloc(40, 1)); // usage 40

    const over = Buffer.alloc(70, 9); // 40 + 70 = 110 > 100
    const res = await put(app, 'itm', 'big.bin', over);
    expect(res.statusCode).toBe(403);
    expect(res.headers['content-type']).toContain('application/xml');
    expect(res.body).toContain('<Code>QuotaExceeded</Code>');

    // Usage unchanged, reservation released, and the rejected bytes left NO sealed blob.
    const usage = await repo.getUserStorage(USER);
    expect(usage.committedBytes).toBe(40n);
    expect(usage.reservedBytes).toBe(0n);
    expect(existsSync(path.join(blobStore.rootDir, storageKeys.blob(sha256hex(over))))).toBe(false);
  });

  it('charges only the GROWTH on an overwrite, and frees bytes on a shrink (dedup-/overwrite-aware)', async () => {
    const { app, repo } = await harness({ IA_QUOTA_STORAGE_BYTES: '1000' });
    await put(app, 'itm', 'f.bin', Buffer.alloc(100, 1));
    expect((await repo.getUserStorage(USER)).committedBytes).toBe(100n);

    // Overwrite 100 → 250: charges only +150 (logical item size becomes 250).
    await put(app, 'itm', 'f.bin', Buffer.alloc(250, 2));
    expect((await repo.getUserStorage(USER)).committedBytes).toBe(250n);

    // Overwrite 250 → 30 (shrink): charge 0, committed recomputes DOWN to truth.
    await put(app, 'itm', 'f.bin', Buffer.alloc(30, 3));
    expect((await repo.getUserStorage(USER)).committedBytes).toBe(30n);
  });

  it('allows a same-size overwrite even when the owner is already at the cap', async () => {
    const { app, repo } = await harness({ IA_QUOTA_STORAGE_BYTES: '50' });
    expect((await put(app, 'itm', 'f.bin', Buffer.alloc(50, 1))).statusCode).toBe(200);
    expect((await repo.getUserStorage(USER)).committedBytes).toBe(50n);
    // Re-PUT the same size (charge 0) must succeed at the cap.
    expect((await put(app, 'itm', 'f.bin', Buffer.alloc(50, 2))).statusCode).toBe(200);
  });

  it('counts logical bytes even when the payload dedups to an existing blob (across items)', async () => {
    const { app, repo } = await harness({ IA_QUOTA_STORAGE_BYTES: '1000' });
    const bytes = Buffer.alloc(300, 7);
    await put(app, 'itm-a', 'f.bin', bytes);
    await put(app, 'itm-b', 'f.bin', bytes); // identical bytes dedup physically but count logically
    expect((await repo.getUserStorage(USER)).committedBytes).toBe(600n);
  });

  it('unlimited storage (cap 0) never rejects on storage', async () => {
    const { app } = await harness({ IA_QUOTA_STORAGE_BYTES: '0' });
    expect((await put(app, 'itm', 'big.bin', Buffer.alloc(5000, 1))).statusCode).toBe(200);
  });
});

describe('ias3 per-file cap (maxUploadBytes)', () => {
  it('rejects early on the declared content-length with 400 EntityTooLarge', async () => {
    const { app, blobStore } = await harness({ IA_QUOTA_UPLOAD_BYTES: '50', IA_QUOTA_STORAGE_BYTES: '0' });
    const over = Buffer.alloc(60, 1);
    const res = await put(app, 'itm', 'f.bin', over);
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('<Code>EntityTooLarge</Code>');
    // No blob sealed for the rejected upload.
    expect(existsSync(path.join(blobStore.rootDir, storageKeys.blob(sha256hex(over))))).toBe(false);
  });

  it('admits a file at exactly the per-file cap', async () => {
    const { app } = await harness({ IA_QUOTA_UPLOAD_BYTES: '50', IA_QUOTA_STORAGE_BYTES: '0' });
    expect((await put(app, 'itm', 'f.bin', Buffer.alloc(50, 1))).statusCode).toBe(200);
  });
});

describe('ias3 orphaned-blob reclamation (slice f, review #4)', () => {
  const WRONG_MD5 = 'deadbeef'.repeat(4); // 32 hex chars that will not match the real md5

  /** PUT a payload with a deliberately-wrong Content-MD5, so the seal succeeds then the digest check
   *  rejects (BadDigest) — the post-seal rejection path that would otherwise orphan the blob. */
  function putBadDigest(app: FastifyInstance, item: string, file: string, payload: Buffer) {
    return app.inject({
      method: 'PUT',
      url: `/${item}/${file}`,
      headers: {
        authorization: AUTH,
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
        'content-md5': WRONG_MD5,
      },
      payload,
    });
  }

  it('reclaims a just-sealed blob when a post-seal rejection leaves it UNREFERENCED', async () => {
    const { app, blobStore, repo } = await harness({ IA_QUOTA_STORAGE_BYTES: '0' });
    const bytes = Buffer.alloc(120, 5);
    const sha = sha256hex(bytes);

    const res = await putBadDigest(app, 'itm', 'f.bin', bytes);
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('<Code>BadDigest</Code>');

    // The blob was sealed BEFORE the digest check; since no revision references it, it is reclaimed.
    expect(existsSync(path.join(blobStore.rootDir, storageKeys.blob(sha)))).toBe(false);
    expect(await repo.isBlobReferenced(sha)).toBe(false);
  });

  it('does NOT delete a blob another revision references, even when THIS upload is rejected', async () => {
    const { app, blobStore, repo } = await harness({ IA_QUOTA_STORAGE_BYTES: '0' });
    const bytes = Buffer.alloc(200, 8);
    const sha = sha256hex(bytes);

    // A successful upload creates a referenced blob for `sha`.
    expect((await put(app, 'itm-a', 'f.bin', bytes)).statusCode).toBe(200);
    expect(existsSync(path.join(blobStore.rootDir, storageKeys.blob(sha)))).toBe(true);

    // A second upload of the SAME bytes with a wrong Content-MD5: the seal dedups to the existing
    // blob, then BadDigest rolls the revision back. The reclaim must RETAIN the blob (itm-a needs it).
    const res = await putBadDigest(app, 'itm-b', 'g.bin', bytes);
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('<Code>BadDigest</Code>');

    expect(existsSync(path.join(blobStore.rootDir, storageKeys.blob(sha)))).toBe(true);
    expect(await repo.isBlobReferenced(sha)).toBe(true);
    // itm-a's file is still intact and downloadable.
    expect((await app.inject({ method: 'GET', url: '/itm-a/f.bin', headers: { authorization: AUTH } })).statusCode).toBe(200);
  });
});

describe('ias3 email-verified gating of uploads (slice f)', () => {
  it('rejects a PUT from an UNVERIFIED keypair with 403 AccessDenied', async () => {
    const { app } = await harness({}, { emailVerified: false });
    const res = await put(app, 'itm', 'f.bin', Buffer.from('hi'));
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('<Code>AccessDenied</Code>');
  });

  it('allows a PUT from a verified keypair', async () => {
    const { app } = await harness({}, { emailVerified: true });
    expect((await put(app, 'itm', 'f.bin', Buffer.from('hi'))).statusCode).toBe(200);
  });
});
