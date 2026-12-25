import { describe, expect, it } from 'vitest';
import { suggestHandle } from './auto-handle';
import { validateUsername } from './username';

describe('a page address taken from a name', () => {
  it('is readable and always well formed', () => {
    expect(suggestHandle('Ada Lovelace')).toBe('ada_lovelace');
    expect(suggestHandle('  Žygimantas  Ąžuolas ')).toBe('zygimantas_azuolas');
    expect(suggestHandle('42 Dom!')).toBe('dom');
    for (const name of ['', '日本語', 'x', '___', 'admin', 'a'.repeat(200), 'Dr. Who-Is #1']) {
      expect(validateUsername(suggestHandle(name)), name).toBeNull();
    }
  });
  it('falls back when nothing usable is left, and never hands out a staff-sounding name', () => {
    expect(suggestHandle('日本語')).toBe('member');
    expect(suggestHandle('Admin')).toBe('member');
  });
  it('leaves room for a number when the plain name is taken', () => {
    expect(validateUsername(`${suggestHandle('a'.repeat(200))}_1234`)).toBeNull();
  });
});
