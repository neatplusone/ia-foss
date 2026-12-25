import { describe, expect, it } from 'vitest';
import { safeNext } from './LoginForm';

describe('safeNext', () => {
  it('keeps plain same-site paths', () => {
    expect(safeNext('/details/some-item')).toBe('/details/some-item');
    expect(safeNext('/edit/x/files?a=1')).toBe('/edit/x/files?a=1');
  });
  it('falls back to the home page for anything that could leave the site', () => {
    for (const bad of [null, '', 'details/x', '//evil.test', '/\\evil.test', 'https://evil.test', 'javascript:alert(1)', '/a\nb']) {
      expect(safeNext(bad)).toBe('/');
    }
  });
});
