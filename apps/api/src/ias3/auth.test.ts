import { describe, expect, it } from 'vitest';
import {
  canReadItem,
  hashSecretSha256,
  InMemoryKeypairVerifier,
  keypairCanMutateItem,
  parseLowAuthorization,
} from './auth.js';

describe('parseLowAuthorization', () => {
  it('parses LOW {access}:{secret}', () => {
    expect(parseLowAuthorization('LOW myaccess:mysecret')).toEqual({
      accessKey: 'myaccess',
      secretKey: 'mysecret',
    });
  });

  it('splits on the first colon only (secret may contain colons)', () => {
    expect(parseLowAuthorization('LOW acc:sec:ret')).toEqual({
      accessKey: 'acc',
      secretKey: 'sec:ret',
    });
  });

  it('returns null for missing, non-LOW, or malformed headers', () => {
    expect(parseLowAuthorization(undefined)).toBeNull();
    expect(parseLowAuthorization('')).toBeNull();
    expect(parseLowAuthorization('AWS4-HMAC-SHA256 ...')).toBeNull();
    expect(parseLowAuthorization('LOW noconcolon')).toBeNull();
    expect(parseLowAuthorization('LOW acc:')).toBeNull(); // empty secret
  });
});

describe('InMemoryKeypairVerifier', () => {
  it('accepts a matching access/secret pair', async () => {
    const v = new InMemoryKeypairVerifier();
    v.addKey('ACCESS', 's3cr3t', { scopes: ['upload'], label: 'test' });
    const r = await v.verify('ACCESS', 's3cr3t');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.keypair.accessKey).toBe('ACCESS');
      expect(r.keypair.scopes).toEqual(['upload']);
    }
  });

  it('rejects an unknown access key', async () => {
    const v = new InMemoryKeypairVerifier();
    const r = await v.verify('nope', 'whatever');
    expect(r).toEqual({ ok: false, reason: 'unknown_key' });
  });

  it('rejects a bad secret', async () => {
    const v = new InMemoryKeypairVerifier([
      { accessKey: 'ACCESS', secretHash: hashSecretSha256('right') },
    ]);
    const r = await v.verify('ACCESS', 'wrong');
    expect(r).toEqual({ ok: false, reason: 'bad_secret' });
  });

  it('rejects a revoked key', async () => {
    const v = new InMemoryKeypairVerifier();
    v.addKey('ACCESS', 's', { revoked: true });
    const r = await v.verify('ACCESS', 's');
    expect(r).toEqual({ ok: false, reason: 'revoked' });
  });
});

describe('canReadItem (slice e — read authorization)', () => {
  const owner = { userId: 'user-A', role: 'uploader' as const };
  const other = { userId: 'user-B', role: 'uploader' as const };
  const admin = { userId: 'user-admin', role: 'admin' as const };
  const mod = { userId: 'user-mod', role: 'moderator' as const };

  it('public is readable by anyone, including an anonymous caller', () => {
    expect(canReadItem(null, { visibility: 'public' })).toBe(true);
    expect(canReadItem(other, { visibility: 'public', createdById: 'user-A' })).toBe(true);
  });

  it('unlisted is readable by anyone with the direct identifier (treated as public for reads)', () => {
    expect(canReadItem(null, { visibility: 'unlisted' })).toBe(true);
    expect(canReadItem(other, { visibility: 'unlisted', createdById: 'user-A' })).toBe(true);
  });

  it('private is readable by its owner', () => {
    expect(canReadItem(owner, { visibility: 'private', createdById: 'user-A' })).toBe(true);
  });

  it('private is NOT readable by an anonymous caller', () => {
    expect(canReadItem(null, { visibility: 'private', createdById: 'user-A' })).toBe(false);
  });

  it('private is NOT readable by a DIFFERENT valid keypair (the core bug fix)', () => {
    expect(canReadItem(other, { visibility: 'private', createdById: 'user-A' })).toBe(false);
  });

  it('private is readable by a privileged role (admin / moderator)', () => {
    expect(canReadItem(admin, { visibility: 'private', createdById: 'user-A' })).toBe(true);
    expect(canReadItem(mod, { visibility: 'private', createdById: 'user-A' })).toBe(true);
  });

  it('NULL-owner private: readable ONLY by a privileged role, never a null principal or ordinary key', () => {
    expect(canReadItem(admin, { visibility: 'private', createdById: null })).toBe(true);
    expect(canReadItem(mod, { visibility: 'private', createdById: null })).toBe(true);
    expect(canReadItem(null, { visibility: 'private', createdById: null })).toBe(false);
    expect(canReadItem(other, { visibility: 'private', createdById: null })).toBe(false);
    // Also when createdById is simply absent (undefined), not explicitly null.
    expect(canReadItem(other, { visibility: 'private' })).toBe(false);
    expect(canReadItem(admin, { visibility: 'private' })).toBe(true);
  });

  it('a principal with no userId cannot match a real owner (only privileged roles pass)', () => {
    const roleOnly = { userId: undefined, role: 'uploader' as const };
    expect(canReadItem(roleOnly, { visibility: 'private', createdById: 'user-A' })).toBe(false);
  });

  it('an EMPTY-STRING userId never matches an owner — incl. an empty-string createdById', () => {
    // The bug: '' === '' would have granted access. Both sides must be a NON-EMPTY string.
    expect(canReadItem({ userId: '', role: 'uploader' }, { visibility: 'private', createdById: '' })).toBe(false);
    expect(canReadItem({ userId: '', role: 'uploader' }, { visibility: 'private', createdById: 'user-A' })).toBe(false);
    expect(canReadItem({ userId: 'user-A', role: 'uploader' }, { visibility: 'private', createdById: '' })).toBe(false);
    // null / undefined on either side also never match (ordinary role).
    expect(canReadItem({ userId: undefined, role: 'uploader' }, { visibility: 'private', createdById: undefined })).toBe(false);
    expect(canReadItem({ userId: 'user-A', role: 'uploader' }, { visibility: 'private', createdById: null })).toBe(false);
    // An empty-string / null-owner private item is still readable by a privileged role.
    expect(canReadItem({ userId: '', role: 'admin' }, { visibility: 'private', createdById: '' })).toBe(true);
  });
});

describe('keypairCanMutateItem (write authorization)', () => {
  const user = (userId: string | undefined, role = 'uploader') => ({ userId, role }) as never;
  it('lets the owner and staff change an owned item, nobody else', () => {
    expect(keypairCanMutateItem(user('u1'), { createdById: 'u1' })).toBe(true);
    expect(keypairCanMutateItem(user('u2'), { createdById: 'u1' })).toBe(false);
    expect(keypairCanMutateItem(user('u2', 'moderator'), { createdById: 'u1' })).toBe(true);
    expect(keypairCanMutateItem(user('u2', 'admin'), { createdById: 'u1' })).toBe(true);
  });
  it('lets ONLY staff change an item with no owner', () => {
    for (const item of [{ createdById: null }, { createdById: undefined }, {}]) {
      expect(keypairCanMutateItem(user('u1'), item)).toBe(false);
      expect(keypairCanMutateItem(user(undefined), item)).toBe(false);
      expect(keypairCanMutateItem(user('u1', 'viewer'), item)).toBe(false);
      expect(keypairCanMutateItem(user('u1', 'moderator'), item)).toBe(true);
      expect(keypairCanMutateItem(user(undefined, 'admin'), item)).toBe(true);
    }
  });
  it('never matches an empty user id against an empty owner', () => {
    expect(keypairCanMutateItem(user(''), { createdById: '' })).toBe(false);
  });
});
