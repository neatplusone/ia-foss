import { describe, expect, it } from 'vitest';
import { openSecret, sealSecret } from './secret-box.js';

const s = 'a'.repeat(40);
describe('secret box', () => {
  it('opens what it sealed, and seals differently each time', () => {
    const a = sealSecret('hunter2-é', s, 'archive-org');
    expect(a).not.toContain('hunter2');
    expect(openSecret(a, s, 'archive-org')).toBe('hunter2-é');
    expect(sealSecret('hunter2-é', s, 'archive-org')).not.toBe(a);
  });
  it('gives nothing with another secret, another purpose, or a changed value', () => {
    const a = sealSecret('x', s, 'archive-org');
    expect(openSecret(a, 'b'.repeat(40), 'archive-org')).toBeNull();
    expect(openSecret(a, s, 'something-else')).toBeNull();
    expect(openSecret(a.slice(0, -2) + 'AA', s, 'archive-org')).toBeNull();
    expect(openSecret('nonsense', s, 'archive-org')).toBeNull();
  });
  it('refuses to work without a real archive secret', () => {
    expect(() => sealSecret('x', 'short', 'p')).toThrow();
  });
});
