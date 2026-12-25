import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_KEYPAIR_SCOPES,
  decryptSecret,
  encryptSecret,
  generateAccessKey,
  generateSecret,
  hashSecretArgon2id,
  verifySecretArgon2id,
} from './keypair';

/**
 * Non-DB unit coverage for the keypair crypto/generation helpers (slice c1). The idempotent
 * issuance path (concurrency, role promotion, DB round-trips) is proven against Postgres in
 * `keypair.db.test.ts`; this suite needs no database.
 */
const ORIGINAL_SECRET = process.env.IA_AUTH_SECRET;

beforeAll(() => {
  process.env.IA_AUTH_SECRET = 'k'.repeat(32);
});
afterAll(() => {
  if (ORIGINAL_SECRET === undefined) delete process.env.IA_AUTH_SECRET;
  else process.env.IA_AUTH_SECRET = ORIGINAL_SECRET;
});

describe('access key + secret generation', () => {
  it('generates url-safe access keys of the expected length, unique per call', () => {
    const a = generateAccessKey();
    const b = generateAccessKey();
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(a.length).toBeGreaterThanOrEqual(16);
    expect(a.length).toBeLessThanOrEqual(24);
    expect(a).not.toBe(b);
  });

  it('generates url-safe secrets carrying >= 32 bytes of entropy', () => {
    const s = generateSecret();
    expect(s).toMatch(/^[A-Za-z0-9_-]+$/);
    // 32 bytes base64url ~= 43 chars; decode and confirm the byte length.
    expect(Buffer.from(s, 'base64url').length).toBe(32);
  });

  it('exposes the default upload/modify scopes', () => {
    expect([...DEFAULT_KEYPAIR_SCOPES]).toEqual(['upload', 'modify']);
  });
});

describe('secretEnc (AES-256-GCM, KEK derived from IA_AUTH_SECRET)', () => {
  it('round-trips a secret through encrypt → decrypt', () => {
    const secret = generateSecret();
    const envelope = encryptSecret(secret);
    expect(envelope).not.toContain(secret);
    expect(decryptSecret(envelope)).toBe(secret);
  });

  it('produces a fresh (random-IV) envelope each call for the same plaintext', () => {
    const secret = 'same-input';
    expect(encryptSecret(secret)).not.toBe(encryptSecret(secret));
  });

  it('fails to decrypt a tampered envelope (GCM auth tag)', () => {
    const envelope = encryptSecret('top-secret');
    const buf = Buffer.from(envelope, 'base64');
    buf[buf.length - 1] ^= 0xff; // flip a ciphertext byte
    expect(() => decryptSecret(buf.toString('base64'))).toThrow();
  });

  it('fails to decrypt under a different IA_AUTH_SECRET (KEK separation)', () => {
    const envelope = encryptSecret('top-secret');
    process.env.IA_AUTH_SECRET = 'j'.repeat(32);
    try {
      expect(() => decryptSecret(envelope)).toThrow();
    } finally {
      process.env.IA_AUTH_SECRET = 'k'.repeat(32);
    }
  });

  it('throws when IA_AUTH_SECRET is missing or too short', () => {
    const saved = process.env.IA_AUTH_SECRET;
    process.env.IA_AUTH_SECRET = 'short';
    try {
      expect(() => encryptSecret('x')).toThrow(/IA_AUTH_SECRET/);
    } finally {
      process.env.IA_AUTH_SECRET = saved;
    }
  });
});

describe('Argon2id hashing (must match apps/api verifier scheme)', () => {
  it('produces an $argon2id$ PHC string that verifies the plaintext', async () => {
    const secret = generateSecret();
    const hash = await hashSecretArgon2id(secret);
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(hash).not.toContain(secret);
    expect(await verifySecretArgon2id(hash, secret)).toBe(true);
    expect(await verifySecretArgon2id(hash, 'wrong')).toBe(false);
  });
});
