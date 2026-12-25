import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { verify as argon2Verify } from '@node-rs/argon2';
import { PrismaClient } from '@ia-foss/db';
import {
  decryptSecret,
  getActiveKeypair,
  provisionVerifiedUser,
  recoverActiveSecret,
  regenerateKeypair,
} from './keypair';

/**
 * DB-backed proof for idempotent keypair issuance (slice c1 / addendum §SESSION-05). Drives the
 * plain exported `provisionVerifiedUser` / `regenerateKeypair` functions the Better-Auth hooks call
 * (`auth.ts`), against Postgres:
 *   - two CONCURRENT first-verifications for one user yield EXACTLY ONE active keypair,
 *   - the stored `secretHash` verifies the plaintext via the SAME `@node-rs/argon2` verify call
 *     apps/api's `PrismaKeypairVerifier` makes,
 *   - `secretEnc` decrypts back to that same plaintext,
 *   - the user's role is promoted `viewer → uploader`.
 *
 * Gated on `ITEMS_TEST_DATABASE_URL` exactly like apps/api's DB suites: unset ⇒ skipped so the
 * default (no-DB) `vitest run` stays green; set ⇒ a hard guard refuses any DB not ending in `_test`
 * and every test starts from truncated auth tables.
 *
 * Run (inside the project's dev container):
 *   ITEMS_TEST_DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items_test" \
 *     IA_AUTH_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx \
 *     pnpm exec vitest run app/lib/keypair.db.test.ts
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

describeDb('keypair issuance (idempotent, slice c1)', () => {
  let prisma: PrismaClient;
  const SAVED_SECRET = process.env.IA_AUTH_SECRET;

  beforeAll(async () => {
    process.env.IA_AUTH_SECRET = SAVED_SECRET ?? 'x'.repeat(32);
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
    if (SAVED_SECRET === undefined) delete process.env.IA_AUTH_SECRET;
    else process.env.IA_AUTH_SECRET = SAVED_SECRET;
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE auth."user" RESTART IDENTITY CASCADE;');
  });

  async function makeUser(opts: {
    email: string;
    emailVerified?: boolean;
    role?: 'admin' | 'moderator' | 'uploader' | 'viewer';
  }): Promise<string> {
    const user = await prisma.user.create({
      data: {
        name: opts.email.split('@')[0]!,
        email: opts.email,
        emailVerified: opts.emailVerified ?? true,
        role: opts.role ?? 'viewer',
      },
    });
    return user.id;
  }

  function activeCount(userId: string): Promise<number> {
    return prisma.apiKeypair.count({ where: { userId, revokedAt: null } });
  }

  it('issues exactly ONE active keypair under two concurrent first-verifications', async () => {
    const userId = await makeUser({ email: 'race@example.test', role: 'viewer' });

    const [a, b] = await Promise.all([
      provisionVerifiedUser(userId, prisma),
      provisionVerifiedUser(userId, prisma),
    ]);

    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    // Exactly one of the two concurrent calls minted the key; both resolve to the same active key.
    expect(await activeCount(userId)).toBe(1);
    const created = [a!.created, b!.created].filter(Boolean).length;
    expect(created).toBe(1);
    expect(a!.keypair.accessKey).toBe(b!.keypair.accessKey);
  });

  it('stored secretHash verifies the plaintext via the same @node-rs/argon2 verify apps/api uses', async () => {
    const userId = await makeUser({ email: 'hash@example.test' });
    const issued = await provisionVerifiedUser(userId, prisma);
    expect(issued?.secret).toBeTruthy();

    const row = await prisma.apiKeypair.findFirstOrThrow({ where: { userId, revokedAt: null } });
    expect(row.secretHash.startsWith('$argon2id$')).toBe(true);
    // The exact call apps/api/src/ias3/auth.ts PrismaKeypairVerifier.verify makes:
    expect(await argon2Verify(row.secretHash, issued!.secret!)).toBe(true);
    expect(await argon2Verify(row.secretHash, 'not-the-secret')).toBe(false);
  });

  it('secretEnc round-trips back to the issued plaintext (upload-proxy / reveal path)', async () => {
    const userId = await makeUser({ email: 'enc@example.test' });
    const issued = await provisionVerifiedUser(userId, prisma);

    const row = await prisma.apiKeypair.findFirstOrThrow({ where: { userId, revokedAt: null } });
    expect(row.secretEnc).not.toContain(issued!.secret!);
    expect(decryptSecret(row.secretEnc)).toBe(issued!.secret);

    const recovered = await recoverActiveSecret(userId, prisma);
    expect(recovered?.secret).toBe(issued!.secret);
    expect(recovered?.accessKey).toBe(issued!.keypair.accessKey);
  });

  it('promotes role viewer → uploader on issuance', async () => {
    const userId = await makeUser({ email: 'promote@example.test', role: 'viewer' });
    await provisionVerifiedUser(userId, prisma);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.role).toBe('uploader');
  });

  it('does not downgrade a privileged role on issuance', async () => {
    const userId = await makeUser({ email: 'admin@example.test', role: 'admin' });
    await provisionVerifiedUser(userId, prisma);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.role).toBe('admin');
    expect(await activeCount(userId)).toBe(1);
  });

  it('does NOT issue a keypair for an unverified user', async () => {
    const userId = await makeUser({ email: 'unverified@example.test', emailVerified: false });
    const result = await provisionVerifiedUser(userId, prisma);
    expect(result).toBeNull();
    expect(await activeCount(userId)).toBe(0);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.role).toBe('viewer'); // no promotion without verification
  });

  it('is a no-op on repeated calls once a key exists (converges, created=false)', async () => {
    const userId = await makeUser({ email: 'again@example.test' });
    const first = await provisionVerifiedUser(userId, prisma);
    const second = await provisionVerifiedUser(userId, prisma);
    expect(first!.created).toBe(true);
    expect(second!.created).toBe(false);
    expect(second!.keypair.accessKey).toBe(first!.keypair.accessKey);
    expect(await activeCount(userId)).toBe(1);
  });

  it('regenerate revokes the old key and leaves exactly one active (new secret verifies)', async () => {
    const userId = await makeUser({ email: 'regen@example.test' });
    const first = await provisionVerifiedUser(userId, prisma);
    const oldAccessKey = first!.keypair.accessKey;

    const regen = await regenerateKeypair(userId, prisma);
    expect(regen?.secret).toBeTruthy();
    expect(regen!.keypair.accessKey).not.toBe(oldAccessKey);

    expect(await activeCount(userId)).toBe(1);
    const old = await prisma.apiKeypair.findUniqueOrThrow({ where: { accessKey: oldAccessKey } });
    expect(old.revokedAt).not.toBeNull();

    const active = await getActiveKeypair(userId, prisma);
    expect(active!.accessKey).toBe(regen!.keypair.accessKey);
    expect(await argon2Verify(active!.secretHash, regen!.secret!)).toBe(true);
    expect(decryptSecret(active!.secretEnc)).toBe(regen!.secret);
  });
});
