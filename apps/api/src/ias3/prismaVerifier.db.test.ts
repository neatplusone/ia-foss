import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '@ia-foss/core';
import { PrismaClient } from '@ia-foss/db';
import { hashSecretArgon2id, PrismaKeypairVerifier } from './auth.js';
import { buildServer } from '../server.js';
import { PrismaItemRepository } from '../repo/prisma.js';
import { createTempBlobStore } from '../storage/blobStore.js';

const testEnv = {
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

/**
 * DB-backed suite for `PrismaKeypairVerifier` (plan slice a): it looks up `auth.api_keypair`
 * by accessKey, verifies the presented secret against the stored Argon2id `secretHash`, and
 * returns the principal — the keypair's owning `userId` plus the owner's global `role`
 * (`auth.user.role`). Unknown / revoked / wrong-secret keys are rejected with the right reason.
 *
 * Gated on `ITEMS_TEST_DATABASE_URL` exactly like `prisma.db.test.ts` / `db.test.ts`: unset ⇒
 * the suite skips so the default (no-DB) run stays green; set ⇒ a hard guard refuses any DB not
 * ending in `_test`, and every test starts from truncated auth tables.
 *
 * Run (inside the project's dev container):
 *   ITEMS_TEST_DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items_test" \
 *     pnpm exec vitest run src/ias3/prismaVerifier.db.test.ts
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

describeDb('PrismaKeypairVerifier (CONTRACT §7, Argon2id)', () => {
  let prisma: PrismaClient;
  let verifier: PrismaKeypairVerifier;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await prisma.$connect();
    verifier = new PrismaKeypairVerifier(prisma);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    // CASCADE also clears api_keypair (FK → user) and any item.createdById references.
    await prisma.$executeRawUnsafe('TRUNCATE auth."user" RESTART IDENTITY CASCADE;');
  });

  async function seedKeypair(opts: {
    email: string;
    role: 'admin' | 'moderator' | 'uploader' | 'viewer';
    accessKey: string;
    secret: string;
    label?: string;
    scopes?: string[];
    revoked?: boolean;
  }): Promise<string> {
    const user = await prisma.user.create({
      // A LOW keypair is only ever issued to an email-verified user (keypair issuance fires on the
      // emailVerified false→true event), so a keypair owner is verified by construction. Set it
      // explicitly here: the ias3 write path (slice f) rejects an unverified owner, and these tests
      // exercise ownership/authz, not the verification gate (covered in ias3-quota.test.ts).
      data: {
        name: opts.email.split('@')[0]!,
        email: opts.email,
        role: opts.role,
        emailVerified: true,
      },
    });
    await prisma.apiKeypair.create({
      data: {
        userId: user.id,
        accessKey: opts.accessKey,
        secretHash: await hashSecretArgon2id(opts.secret),
        // secretEnc is NOT NULL in the schema (recoverable ciphertext for the SigV2/V4 target);
        // the LOW verifier never reads it, so a placeholder is fine for this slice's tests.
        secretEnc: 'enc-placeholder',
        scopes: opts.scopes ?? ['upload'],
        label: opts.label,
        revokedAt: opts.revoked ? new Date() : null,
      },
    });
    return user.id;
  }

  it('accepts the correct secret and returns the full principal (userId + role + scopes)', async () => {
    const userId = await seedKeypair({
      email: 'alice@example.test',
      role: 'uploader',
      accessKey: 'AKIA_ALICE',
      secret: 'correct horse battery staple',
      label: "Alice's key",
      scopes: ['upload'],
    });

    const r = await verifier.verify('AKIA_ALICE', 'correct horse battery staple');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.keypair.accessKey).toBe('AKIA_ALICE');
      expect(r.keypair.userId).toBe(userId);
      expect(r.keypair.role).toBe('uploader');
      expect(r.keypair.scopes).toEqual(['upload']);
      expect(r.keypair.label).toBe("Alice's key");
    }
  });

  it('carries the admin role through to the principal', async () => {
    await seedKeypair({
      email: 'root@example.test',
      role: 'admin',
      accessKey: 'AKIA_ROOT',
      secret: 's3cr3t-admin',
    });
    const r = await verifier.verify('AKIA_ROOT', 's3cr3t-admin');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.keypair.role).toBe('admin');
  });

  it('rejects a wrong secret with reason bad_secret', async () => {
    await seedKeypair({
      email: 'bob@example.test',
      role: 'uploader',
      accessKey: 'AKIA_BOB',
      secret: 'the-real-secret',
    });
    const r = await verifier.verify('AKIA_BOB', 'not-the-secret');
    expect(r).toEqual({ ok: false, reason: 'bad_secret' });
  });

  it('rejects an unknown access key with reason unknown_key', async () => {
    const r = await verifier.verify('AKIA_NOBODY', 'whatever');
    expect(r).toEqual({ ok: false, reason: 'unknown_key' });
  });

  it('rejects a revoked key with reason revoked (even with the right secret)', async () => {
    await seedKeypair({
      email: 'ex@example.test',
      role: 'uploader',
      accessKey: 'AKIA_REVOKED',
      secret: 'still-knows-it',
      revoked: true,
    });
    const r = await verifier.verify('AKIA_REVOKED', 'still-knows-it');
    expect(r).toEqual({ ok: false, reason: 'revoked' });
  });

  it('touches lastUsedAt on a successful verification', async () => {
    await seedKeypair({
      email: 'carol@example.test',
      role: 'uploader',
      accessKey: 'AKIA_CAROL',
      secret: 'carol-secret',
    });
    const before = await prisma.apiKeypair.findUniqueOrThrow({ where: { accessKey: 'AKIA_CAROL' } });
    expect(before.lastUsedAt).toBeNull();

    const r = await verifier.verify('AKIA_CAROL', 'carol-secret');
    expect(r.ok).toBe(true);

    const after = await prisma.apiKeypair.findUniqueOrThrow({ where: { accessKey: 'AKIA_CAROL' } });
    expect(after.lastUsedAt).not.toBeNull();
  });

  it('stores an Argon2id PHC hash, not the raw secret or a plain SHA-256', async () => {
    await seedKeypair({
      email: 'dave@example.test',
      role: 'uploader',
      accessKey: 'AKIA_DAVE',
      secret: 'dave-secret',
    });
    const row = await prisma.apiKeypair.findUniqueOrThrow({ where: { accessKey: 'AKIA_DAVE' } });
    expect(row.secretHash.startsWith('$argon2id$')).toBe(true);
    expect(row.secretHash).not.toContain('dave-secret');
  });

  // End-to-end over Postgres: verifier → principal → handler stamps createdById → Prisma
  // persists it, and the ownership check denies a cross-user write at the DB layer (not just
  // in-memory). Proves the real chain the production path runs (addendum §SESSION-01).
  describe('ias3 PUT ownership persisted to Postgres', () => {
    function serverWithDb(): FastifyInstance {
      return buildServer(loadConfig(testEnv), {
        repo: new PrismaItemRepository(prisma),
        blobStore: createTempBlobStore(),
        keypairVerifier: verifier,
      });
    }

    it('an authed auto-create PUT stamps items.item.createdById = the keypair owner', async () => {
      const userId = await seedKeypair({
        email: 'owner@example.test',
        role: 'uploader',
        accessKey: 'AKIA_OWNER',
        secret: 'owner-secret',
      });
      const app = serverWithDb();
      const put = await app.inject({
        method: 'PUT',
        url: '/owned-item/doc.txt',
        headers: {
          authorization: 'LOW AKIA_OWNER:owner-secret',
          'content-type': 'application/octet-stream',
          'x-archive-auto-make-bucket': '1',
        },
        payload: 'owned bytes',
      });
      expect(put.statusCode).toBe(200);
      const row = await prisma.item.findUniqueOrThrow({ where: { identifier: 'owned-item' } });
      expect(row.createdById).toBe(userId);
      await app.close();
    });

    it("a different user cannot write to an existing owned item (AccessDenied, no new file)", async () => {
      await seedKeypair({ email: 'a@example.test', role: 'uploader', accessKey: 'AKIA_A', secret: 'a-secret' });
      await seedKeypair({ email: 'b@example.test', role: 'uploader', accessKey: 'AKIA_B', secret: 'b-secret' });
      const app = serverWithDb();

      await app.inject({
        method: 'PUT',
        url: '/a-owned/first.txt',
        headers: {
          authorization: 'LOW AKIA_A:a-secret',
          'content-type': 'application/octet-stream',
          'x-archive-auto-make-bucket': '1',
        },
        payload: 'first',
      });

      const intruder = await app.inject({
        method: 'PUT',
        url: '/a-owned/b-file.txt',
        headers: {
          authorization: 'LOW AKIA_B:b-secret',
          'content-type': 'application/octet-stream',
        },
        payload: 'intrusion',
      });
      expect(intruder.statusCode).toBe(403);
      expect(intruder.body).toContain('<Code>AccessDenied</Code>');

      const row = await prisma.item.findUniqueOrThrow({
        where: { identifier: 'a-owned' },
        include: { files: true },
      });
      expect(row.files.map((f) => f.filename)).toEqual(['first.txt']);
      await app.close();
    });

    it('an admin can write to an item owned by someone else', async () => {
      await seedKeypair({ email: 'u@example.test', role: 'uploader', accessKey: 'AKIA_U', secret: 'u-secret' });
      await seedKeypair({ email: 'admin@example.test', role: 'admin', accessKey: 'AKIA_ADM', secret: 'adm-secret' });
      const app = serverWithDb();

      await app.inject({
        method: 'PUT',
        url: '/u-owned/first.txt',
        headers: {
          authorization: 'LOW AKIA_U:u-secret',
          'content-type': 'application/octet-stream',
          'x-archive-auto-make-bucket': '1',
        },
        payload: 'first',
      });
      const adminPut = await app.inject({
        method: 'PUT',
        url: '/u-owned/admin-file.txt',
        headers: {
          authorization: 'LOW AKIA_ADM:adm-secret',
          'content-type': 'application/octet-stream',
        },
        payload: 'by admin',
      });
      expect(adminPut.statusCode).toBe(200);
      await app.close();
    });
  });
});
