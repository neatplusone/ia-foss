/**
 * Per-user ias3 keypair issuance + crypto (Phase 6, slice c1 — session subsystem).
 *
 * SERVER ONLY. Pulls in `@node-rs/argon2` (native), `node:crypto`, and the Prisma client, and
 * reads `IA_AUTH_SECRET`. It must never be imported into a client component — the /account page
 * (server component), its server actions, and the Better-Auth server instance (`auth.ts`) are its
 * only callers.
 *
 * What this owns (addendum §SESSION-05 + the "per-user keypairs EXPOSED to the user" fork):
 *   - Idempotent issuance of exactly ONE active `auth.api_keypair` per user, triggered when a
 *     user's email becomes verified (public open-registration posture). Concurrent verifications
 *     converge on a single active key via a `SELECT … FOR UPDATE` lock on the user row.
 *   - `secretHash` = Argon2id(secret) using the SAME scheme apps/api's `PrismaKeypairVerifier`
 *     verifies against (`apps/api/src/ias3/auth.ts` `hashSecretArgon2id` → `@node-rs/argon2`
 *     defaults, a self-describing `$argon2id$…` PHC string).
 *   - `secretEnc` = AES-256-GCM(secret) under a key DERIVED from `IA_AUTH_SECRET` (HKDF-SHA256),
 *     so the upload proxy (slice d) and the /account "reveal" can recover the plaintext secret.
 *     The raw secret is NEVER stored in plaintext and NEVER logged.
 *   - Role promotion `viewer → uploader` on verification (addendum fork), atomic with issuance.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { hash as argon2Hash, verify as argon2Verify } from '@node-rs/argon2';
import { getPrisma } from '@ia-foss/db';
import type { ApiKeypair, PrismaClient } from '@ia-foss/db';

/** Scopes stamped on a user's default key. The ias3 surface records these; scope ENFORCEMENT on
 *  writes is a later slice — this key is a full upload/modify credential for its owner's items. */
export const DEFAULT_KEYPAIR_SCOPES = ['upload', 'modify'] as const;
/** Human label shown on /account; matches archive.org's "your S3 keys" framing. */
export const DEFAULT_KEYPAIR_LABEL = 'Default ias3 key';

// --- secret / access-key generation -----------------------------------------------------------

/** A url-safe access key (`A-Za-z0-9-_`), 20 chars / 120 bits — collision-free in practice. */
export function generateAccessKey(): string {
  return randomBytes(15).toString('base64url');
}

/** A url-safe secret, 32 bytes of entropy (base64url, ~43 chars). Never persisted in plaintext. */
export function generateSecret(): string {
  return randomBytes(32).toString('base64url');
}

// --- secretEnc crypto (AES-256-GCM, KEK derived from IA_AUTH_SECRET) ---------------------------

/** Current key-encryption-key version. Stored as the envelope's first byte so `IA_AUTH_SECRET`
 *  rotation can be layered later (derive a v2 KEK, re-encrypt lazily) without ambiguity. */
const KEK_VERSION = 1;
/** Fixed HKDF salt — domain-separates the keypair KEK from any other use of `IA_AUTH_SECRET`
 *  (e.g. Better-Auth session signing). Not secret; its job is separation, not entropy. */
const HKDF_SALT = Buffer.from('ia-foss/ias3-keypair-enc', 'utf8');

function requireAuthSecret(): string {
  const secret = process.env.IA_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error(
      'IA_AUTH_SECRET must be set (>= 32 chars) to encrypt/decrypt ias3 keypair secrets.',
    );
  }
  return secret;
}

/** Derive the 32-byte AES KEK for a given envelope version from `IA_AUTH_SECRET` via HKDF-SHA256.
 *  The info string binds the derivation to both this purpose and the version. */
function deriveKek(version: number): Buffer {
  const ikm = Buffer.from(requireAuthSecret(), 'utf8');
  const info = Buffer.from(`ias3-keypair-enc/v${version}`, 'utf8');
  return Buffer.from(hkdfSync('sha256', ikm, HKDF_SALT, info, 32));
}

/**
 * AES-256-GCM encrypt a secret for `api_keypair.secretEnc`. Envelope (base64) =
 * `version(1) || iv(12) || authTag(16) || ciphertext`. Authenticated: a tampered envelope or the
 * wrong `IA_AUTH_SECRET` fails `decryptSecret` loudly rather than returning garbage.
 */
export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKek(KEK_VERSION), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([KEK_VERSION]), iv, tag, ciphertext]).toString('base64');
}

/** Reverse of {@link encryptSecret}. Throws on a malformed/tampered envelope or wrong KEK. */
export function decryptSecret(envelope: string): string {
  const buf = Buffer.from(envelope, 'base64');
  if (buf.length < 1 + 12 + 16) throw new Error('secretEnc envelope too short');
  const version = buf[0]!;
  const iv = buf.subarray(1, 13);
  const tag = buf.subarray(13, 29);
  const ciphertext = buf.subarray(29);
  const decipher = createDecipheriv('aes-256-gcm', deriveKek(version), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

// --- Argon2id hashing (MUST match apps/api/src/ias3/auth.ts hashSecretArgon2id) ----------------

/** Argon2id PHC hash of a secret, identical scheme to apps/api's verifier (default params, a
 *  self-describing `$argon2id$v=19$…` string). apps/api's `PrismaKeypairVerifier` verifies the
 *  presented LOW secret against exactly this. */
export function hashSecretArgon2id(secret: string): Promise<string> {
  return argon2Hash(secret);
}

/** Verify a plaintext against an Argon2id PHC hash (same call apps/api's verifier makes). */
export function verifySecretArgon2id(hash: string, secret: string): Promise<boolean> {
  return argon2Verify(hash, secret);
}

// --- issuance -----------------------------------------------------------------------------------

export interface IssuedKeypair {
  /** The persisted row. */
  keypair: ApiKeypair;
  /** The one-time plaintext secret — present only when this call MINTED a new key. Show once,
   *  never persist, never log. A converge-on-existing call returns `undefined` here. */
  secret?: string;
  /** True when this call minted a new key; false when it converged on a pre-existing active key. */
  created: boolean;
}

interface Prepared {
  accessKey: string;
  secret: string;
  secretHash: string;
  secretEnc: string;
}

/** Mint fresh credentials (random access key + secret, Argon2id hash, AES-GCM envelope) OUTSIDE
 *  any transaction so the slow KDF never widens the row-lock window. */
async function prepareCredentials(): Promise<Prepared> {
  const accessKey = generateAccessKey();
  const secret = generateSecret();
  const [secretHash, secretEnc] = await Promise.all([
    hashSecretArgon2id(secret),
    Promise.resolve(encryptSecret(secret)),
  ]);
  return { accessKey, secret, secretHash, secretEnc };
}

/**
 * Issue the user's active ias3 keypair when their email becomes verified, idempotently
 * (addendum §SESSION-05). Safe to call repeatedly and concurrently; converges on exactly ONE
 * active key per user.
 *
 * Trigger: Better-Auth's `emailVerification.afterEmailVerification` (the precise false→true
 * event) and, as a safety net for already-verified accounts, `databaseHooks.session.create.after`
 * (see `auth.ts`). Both just call this.
 *
 * Mechanism:
 *   1. Fast path (no lock): if an active key already exists, return it — keeps the per-sign-in
 *      safety-net call cheap (one indexed read).
 *   2. Eligibility: the user must exist AND be `emailVerified`. An unverified user is never issued
 *      a key (defense for the session-hook path, which fires on every sign-in).
 *   3. Issuance tx: `SELECT … FOR UPDATE` the user row, RE-CHECK for an active key under the lock
 *      (the real idempotency guard — a concurrent first-login that lost the race sees the winner's
 *      key here), else insert exactly one and promote `viewer → uploader` in the same tx.
 *
 * Returns the active keypair, or `null` when the user is absent / not yet verified.
 */
export async function provisionVerifiedUser(
  userId: string,
  prisma: PrismaClient = getPrisma(),
): Promise<IssuedKeypair | null> {
  // 1. Fast path — steady state (key already exists).
  const existing = await prisma.apiKeypair.findFirst({
    where: { userId, revokedAt: null },
    orderBy: { createdAt: 'desc' },
  });
  if (existing) return { keypair: existing, created: false };

  // 2. Eligibility.
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, role: true, emailVerified: true },
  });
  if (!user || !user.emailVerified) return null;

  // Prepare credentials before taking the lock so Argon2id runs outside the critical section.
  const prepared = await prepareCredentials();

  // 3. Issuance under a user-row lock.
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM auth."user" WHERE id = ${userId} FOR UPDATE`;

    const underLock = await tx.apiKeypair.findFirst({
      where: { userId, revokedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    if (underLock) return { keypair: underLock, created: false };

    const fresh = await tx.user.findUnique({
      where: { id: userId },
      select: { role: true, emailVerified: true },
    });
    if (!fresh || !fresh.emailVerified) return null;

    const keypair = await tx.apiKeypair.create({
      data: {
        userId,
        accessKey: prepared.accessKey,
        secretHash: prepared.secretHash,
        secretEnc: prepared.secretEnc,
        label: DEFAULT_KEYPAIR_LABEL,
        scopes: [...DEFAULT_KEYPAIR_SCOPES],
      },
    });

    // Promote viewer → uploader on verification (addendum fork). Never downgrade a privileged role.
    if (fresh.role === 'viewer') {
      await tx.user.update({ where: { id: userId }, data: { role: 'uploader' } });
    }

    return { keypair, secret: prepared.secret, created: true };
  });
}

/**
 * Regenerate the user's keypair: revoke every current active key and mint a fresh one, atomically
 * (same single-active-key invariant as issuance). Returns the new row + its one-time plaintext
 * secret. Also promotes `viewer → uploader` defensively (a user regenerating is an uploader).
 *
 * Requires the user to be verified — the /account action only calls this for the authenticated,
 * verified owner.
 */
export async function regenerateKeypair(
  userId: string,
  prisma: PrismaClient = getPrisma(),
): Promise<IssuedKeypair | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { emailVerified: true },
  });
  if (!user || !user.emailVerified) return null;

  const prepared = await prepareCredentials();

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM auth."user" WHERE id = ${userId} FOR UPDATE`;

    await tx.apiKeypair.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    const keypair = await tx.apiKeypair.create({
      data: {
        userId,
        accessKey: prepared.accessKey,
        secretHash: prepared.secretHash,
        secretEnc: prepared.secretEnc,
        label: DEFAULT_KEYPAIR_LABEL,
        scopes: [...DEFAULT_KEYPAIR_SCOPES],
      },
    });

    const fresh = await tx.user.findUnique({ where: { id: userId }, select: { role: true } });
    if (fresh?.role === 'viewer') {
      await tx.user.update({ where: { id: userId }, data: { role: 'uploader' } });
    }

    return { keypair, secret: prepared.secret, created: true };
  });
}

/** The user's current active keypair row, or null. Read-only; no issuance side effect. */
export function getActiveKeypair(
  userId: string,
  prisma: PrismaClient = getPrisma(),
): Promise<ApiKeypair | null> {
  return prisma.apiKeypair.findFirst({
    where: { userId, revokedAt: null },
    orderBy: { createdAt: 'desc' },
  });
}

/**
 * Recover the plaintext secret of the user's active keypair by decrypting `secretEnc`. For the
 * authenticated OWNER only — callers (the /account reveal action, the upload proxy) MUST have
 * already established that `userId` is the current principal. Returns null when the user has no
 * active key.
 */
export async function recoverActiveSecret(
  userId: string,
  prisma: PrismaClient = getPrisma(),
): Promise<{ accessKey: string; secret: string } | null> {
  const keypair = await getActiveKeypair(userId, prisma);
  if (!keypair) return null;
  return { accessKey: keypair.accessKey, secret: decryptSecret(keypair.secretEnc) };
}
