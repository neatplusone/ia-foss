import { describe, expect, it } from 'vitest';
import { languageName } from './language-name';

describe('languageName', () => {
  it('names three- and two-letter codes', () => {
    expect(languageName('lit')).toBe('Lithuanian');
    expect(languageName('eng')).toBe('English');
    expect(languageName('lt')).toBe('Lithuanian');
    expect(languageName('ger')).toBe('German');
    expect(languageName('zxx')).toBe('No linguistic content');
  });

  it('ignores case and surrounding spaces', () => {
    expect(languageName(' ENG ')).toBe('English');
  });

  it('shows anything that is not a known code as written', () => {
    expect(languageName('xyz')).toBe('xyz');
    expect(languageName('English')).toBe('English');
    expect(languageName('Lithuanian; English')).toBe('Lithuanian; English');
    expect(languageName('')).toBe('');
    expect(languageName('not a code!')).toBe('not a code!');
  });
});
