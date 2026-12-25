import { describe, expect, it } from 'vitest';
import { itemNameFrom } from './item-import';

describe('what someone typed → an archive.org item name', () => {
  it('takes the bare name and the usual links', () => {
    expect(itemNameFrom(' in_chancery_0709_librivox ')).toBe('in_chancery_0709_librivox');
    expect(itemNameFrom('https://archive.org/details/in_chancery_0709_librivox')).toBe('in_chancery_0709_librivox');
    expect(itemNameFrom('archive.org/details/Some.Item-1?tab=about')).toBe('Some.Item-1');
    expect(itemNameFrom('https://www.archive.org/download/abc/file.mp3')).toBe('abc');
    expect(itemNameFrom('http://archive.org/metadata/abc')).toBe('abc');
  });
  it('refuses anything else', () => {
    for (const bad of ['', '  ', 'two words', '../etc/passwd', 'https://evil.example/details/abc', 'a/b', '-leading', 'x'.repeat(101), '%E0%A4%A']) {
      expect(itemNameFrom(bad)).toBeNull();
    }
  });
});
