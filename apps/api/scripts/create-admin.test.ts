import { scryptSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hashPassword, parseArgs } from './create-admin.js';

describe('create-admin', () => {
  it('stores a password the sign-in library can verify (scrypt N=16384 r=16 p=1, 64 bytes)', async () => {
    const hash = await hashPassword('correct horse battery');
    const [salt, key] = hash.split(':');
    expect(salt).toMatch(/^[0-9a-f]{32}$/);
    const again = scryptSync('correct horse battery'.normalize('NFKC'), salt!, 64, {
      N: 16384,
      r: 16,
      p: 1,
      maxmem: 128 * 16384 * 16 * 2,
    }).toString('hex');
    expect(key).toBe(again);
    expect(await hashPassword('correct horse battery')).not.toBe(hash); // fresh salt each time
  });

  it('parses its arguments and refuses anything unclear', () => {
    expect(parseArgs(['Me@Example.org'])).toEqual({ email: 'me@example.org', role: undefined, resetPassword: false });
    expect(parseArgs(['a@b.co', '--role', 'owner'])).toMatchObject({ role: 'owner' });
    expect(parseArgs(['a@b.co', '--role', 'moderator', '--reset-password'])).toEqual({
      email: 'a@b.co',
      role: 'moderator',
      resetPassword: true,
    });
    for (const bad of [[], ['not-an-email'], ['a@b.co', '--role', 'root'], ['a@b.co', 'c@d.co'], ['a@b.co', '--x']]) {
      expect(typeof parseArgs(bad)).toBe('string');
    }
  });
});
