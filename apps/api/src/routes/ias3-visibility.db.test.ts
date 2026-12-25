import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '@ia-foss/core';
import { PrismaClient } from '@ia-foss/db';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { PrismaItemRepository } from '../repo/prisma.js';
import { ItemExistsError } from '../repo/types.js';
import { createTempBlobStore } from '../storage/blobStore.js';

/**
 * DB-verified item-visibility persistence (addendum §SESSION-03). Proves against a real Postgres
 * that the ias3 `x-archive-visibility` header maps to the `items.item.visibility` COLUMN (not a
 * `metadata_field` row), that a private create lands private+owned in a single INSERT (never
 * transiently public), that an owner can change visibility while a non-owner cannot, and that a
 * plain file PUT does not alter it. The in-memory analogs are in `ias3-visibility.test.ts`.
 *
 * Gated on `ITEMS_TEST_DATABASE_URL` (unset ⇒ skip so the no-DB run stays green); a hard guard
 * refuses any DB whose name does not end in `_test`. Ownership needs a real `auth.user` row (the
 * `item.createdById` FK), so each test starts from a truncated auth+items graph and seeds users.
 *
 * Run (inside the project's dev container):
 *   ITEMS_TEST_DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items_test" \
 *     DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items" \
 *     pnpm exec vitest run src/routes/ias3-visibility.db.test.ts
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

describeDb('ias3 visibility → Postgres column (addendum §SESSION-03)', () => {
  let prisma: PrismaClient;
  let repo: PrismaItemRepository;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await prisma.$connect();
    repo = new PrismaItemRepository(prisma);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    // Truncating auth.user CASCADE also clears api_keypair and the whole items graph (items.item
    // references auth.user via createdById); listed items tables are explicit for clarity.
    await prisma.$executeRawUnsafe(
      'TRUNCATE auth."user", items.item, items.item_file, items.file_revision, ' +
        'items.metadata_field RESTART IDENTITY CASCADE;',
    );
  });

  /** Seed a user and register an in-memory keypair whose owner is that real user id (FK-safe). */
  async function seedUser(
    verifier: InMemoryKeypairVerifier,
    opts: { email: string; role: 'admin' | 'moderator' | 'uploader' | 'viewer'; accessKey: string; secret: string },
  ): Promise<string> {
    const user = await prisma.user.create({
      data: { name: opts.email.split('@')[0]!, email: opts.email, role: opts.role },
    });
    verifier.addKey(opts.accessKey, opts.secret, { userId: user.id, role: opts.role, scopes: ['upload'] });
    return user.id;
  }

  function serverWith(verifier: InMemoryKeypairVerifier): FastifyInstance {
    return buildServer(loadConfig(testEnv), { repo, blobStore: createTempBlobStore(), keypairVerifier: verifier });
  }

  async function visibilityMetaRow(identifier: string) {
    return prisma.metadataField.findFirst({ where: { item: { identifier }, key: 'visibility' } });
  }

  it('create with x-archive-visibility: private → column private, owned, NO metadata row (one INSERT)', async () => {
    const verifier = new InMemoryKeypairVerifier();
    const userId = await seedUser(verifier, { email: 'owner@ex.test', role: 'uploader', accessKey: 'AK_O', secret: 'SK_O' });
    const app = serverWith(verifier);

    const put = await app.inject({
      method: 'PUT',
      url: '/db-priv/doc.txt',
      headers: {
        authorization: 'LOW AK_O:SK_O',
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
        'x-archive-visibility': 'private',
      },
      payload: 'secret bytes',
    });
    expect(put.statusCode).toBe(200);

    const row = await prisma.item.findUniqueOrThrow({ where: { identifier: 'db-priv' } });
    expect(row.visibility).toBe('private'); // DB-verified column
    expect(row.createdById).toBe(userId); // owned in the same create
    expect(await visibilityMetaRow('db-priv')).toBeNull(); // not a metadata row
    await app.close();
  });

  it('create without the header → column public', async () => {
    const verifier = new InMemoryKeypairVerifier();
    await seedUser(verifier, { email: 'o2@ex.test', role: 'uploader', accessKey: 'AK_O2', secret: 'SK_O2' });
    const app = serverWith(verifier);

    const put = await app.inject({
      method: 'PUT',
      url: '/db-default/doc.txt',
      headers: {
        authorization: 'LOW AK_O2:SK_O2',
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
      },
      payload: 'x',
    });
    expect(put.statusCode).toBe(200);
    const row = await prisma.item.findUniqueOrThrow({ where: { identifier: 'db-default' } });
    expect(row.visibility).toBe('public');
    await app.close();
  });

  it('owner changes public → private on an existing item, persisted to the column', async () => {
    const verifier = new InMemoryKeypairVerifier();
    await seedUser(verifier, { email: 'o3@ex.test', role: 'uploader', accessKey: 'AK_O3', secret: 'SK_O3' });
    const app = serverWith(verifier);

    await app.inject({
      method: 'PUT',
      url: '/db-chg/doc.txt',
      headers: { authorization: 'LOW AK_O3:SK_O3', 'content-type': 'application/octet-stream', 'x-archive-auto-make-bucket': '1' },
      payload: 'x',
    });
    expect((await prisma.item.findUniqueOrThrow({ where: { identifier: 'db-chg' } })).visibility).toBe('public');

    const chg = await app.inject({
      method: 'PUT',
      url: '/db-chg',
      headers: { authorization: 'LOW AK_O3:SK_O3', 'x-archive-visibility': 'private' },
    });
    expect(chg.statusCode).toBe(200);
    expect((await prisma.item.findUniqueOrThrow({ where: { identifier: 'db-chg' } })).visibility).toBe('private');
    await app.close();
  });

  it('a different non-admin user cannot change visibility (AccessDenied, column unchanged)', async () => {
    const verifier = new InMemoryKeypairVerifier();
    await seedUser(verifier, { email: 'a@ex.test', role: 'uploader', accessKey: 'AK_A', secret: 'SK_A' });
    await seedUser(verifier, { email: 'b@ex.test', role: 'uploader', accessKey: 'AK_B', secret: 'SK_B' });
    const app = serverWith(verifier);

    await app.inject({
      method: 'PUT',
      url: '/db-owned/doc.txt',
      headers: { authorization: 'LOW AK_A:SK_A', 'content-type': 'application/octet-stream', 'x-archive-auto-make-bucket': '1' },
      payload: 'x',
    });

    const intruder = await app.inject({
      method: 'PUT',
      url: '/db-owned',
      headers: { authorization: 'LOW AK_B:SK_B', 'x-archive-visibility': 'private' },
    });
    expect(intruder.statusCode).toBe(403);
    expect(intruder.body).toContain('<Code>AccessDenied</Code>');
    expect((await prisma.item.findUniqueOrThrow({ where: { identifier: 'db-owned' } })).visibility).toBe('public');
    await app.close();
  });

  it('a plain owner file PUT without the header leaves the column unchanged', async () => {
    const verifier = new InMemoryKeypairVerifier();
    await seedUser(verifier, { email: 'o4@ex.test', role: 'uploader', accessKey: 'AK_O4', secret: 'SK_O4' });
    const app = serverWith(verifier);

    // Create private.
    await app.inject({
      method: 'PUT',
      url: '/db-keep/doc.txt',
      headers: {
        authorization: 'LOW AK_O4:SK_O4',
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
        'x-archive-visibility': 'private',
      },
      payload: 'v1',
    });
    // Overwrite the file WITHOUT a visibility header.
    const put2 = await app.inject({
      method: 'PUT',
      url: '/db-keep/doc.txt',
      headers: { authorization: 'LOW AK_O4:SK_O4', 'content-type': 'application/octet-stream' },
      payload: 'v2-longer',
    });
    expect(put2.statusCode).toBe(200);
    expect((await prisma.item.findUniqueOrThrow({ where: { identifier: 'db-keep' } })).visibility).toBe('private');
    await app.close();
  });

  it('a bogus visibility value is rejected (400) with no item created', async () => {
    const verifier = new InMemoryKeypairVerifier();
    await seedUser(verifier, { email: 'o5@ex.test', role: 'uploader', accessKey: 'AK_O5', secret: 'SK_O5' });
    const app = serverWith(verifier);

    const put = await app.inject({
      method: 'PUT',
      url: '/db-bogus/doc.txt',
      headers: {
        authorization: 'LOW AK_O5:SK_O5',
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
        'x-archive-visibility': 'open',
      },
      payload: 'x',
    });
    expect(put.statusCode).toBe(400);
    expect(put.body).toContain('<Code>InvalidArgument</Code>');
    expect(await prisma.item.findUnique({ where: { identifier: 'db-bogus' } })).toBeNull();
    await app.close();
  });

  describe('repo.ensureItem visibility column (direct, DB-verified)', () => {
    it('update visibility on an existing item writes the column, not a metadata row', async () => {
      await repo.ensureItem({ identifier: 'r-upd', mediatype: 'texts', visibility: 'public', createIfAbsent: true });
      await repo.ensureItem({ identifier: 'r-upd', visibility: 'unlisted', createIfAbsent: false });
      expect((await prisma.item.findUniqueOrThrow({ where: { identifier: 'r-upd' } })).visibility).toBe('unlisted');
      expect(await visibilityMetaRow('r-upd')).toBeNull();
    });

    it('a merge-only ensureItem (metadata only) leaves the visibility column untouched', async () => {
      await repo.ensureItem({ identifier: 'r-keep', mediatype: 'texts', visibility: 'private', createIfAbsent: true });
      await repo.ensureItem({ identifier: 'r-keep', metadata: { title: ['T'] }, createIfAbsent: false });
      expect((await prisma.item.findUniqueOrThrow({ where: { identifier: 'r-keep' } })).visibility).toBe('private');
    });

    it('onlyIfAbsent creates, and leaves an existing item exactly as it is', async () => {
      await repo.ensureItem({ identifier: 'r-only', mediatype: 'collection', visibility: 'public', metadata: { title: ['New'] }, onlyIfAbsent: true, createIfAbsent: true });
      expect((await prisma.item.findUniqueOrThrow({ where: { identifier: 'r-only' } })).visibility).toBe('public');

      await repo.ensureItem({ identifier: 'r-there', mediatype: 'texts', visibility: 'private', metadata: { title: ['Mine'] }, createIfAbsent: true });
      await expect(
        repo.ensureItem({ identifier: 'r-there', mediatype: 'collection', visibility: 'public', metadata: { title: ['Theirs'] }, onlyIfAbsent: true, createIfAbsent: true }),
      ).rejects.toBeInstanceOf(ItemExistsError);
      const kept = await prisma.item.findUniqueOrThrow({ where: { identifier: 'r-there' }, include: { metadata: true } });
      expect(kept.visibility).toBe('private');
      expect(kept.mediatype).toBe('texts');
      expect(kept.metadata.filter((m) => m.key === 'title').map((m) => m.value)).toEqual(['Mine']);
    });
  });
});
