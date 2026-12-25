import { describe, expect, it } from 'vitest';
import { IdentifierSchema } from './ids.js';

describe('IdentifierSchema', () => {
  it('accepts ordinary identifiers starting with an alphanumeric', () => {
    for (const id of ['abc', 'a.b', 'a_b-c', 'The-Time-Machine', '0day', 'a'.repeat(100)]) {
      expect(IdentifierSchema.safeParse(id).success, id).toBe(true);
    }
  });

  it('accepts user-item identifiers beginning with @', () => {
    for (const id of ['@user', '@u-b.c', '@ab']) {
      expect(IdentifierSchema.safeParse(id).success, id).toBe(true);
    }
  });

  it('rejects a leading period, underscore, or dash (archive.org S3 rule)', () => {
    for (const id of ['.hidden', '_private', '-dash', '..x']) {
      expect(IdentifierSchema.safeParse(id).success, id).toBe(false);
    }
  });

  it('rejects out-of-range lengths', () => {
    expect(IdentifierSchema.safeParse('ab').success).toBe(false); // 2 chars
    expect(IdentifierSchema.safeParse('@a').success).toBe(false); // 2 chars incl. @
    expect(IdentifierSchema.safeParse('a'.repeat(101)).success).toBe(false); // 101 chars
  });

  it('rejects illegal characters', () => {
    for (const id of ['a b', 'a/b', 'a#b', 'a@b', 'café']) {
      expect(IdentifierSchema.safeParse(id).success, id).toBe(false);
    }
  });
});
