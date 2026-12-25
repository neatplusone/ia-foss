import { beforeEach, describe, expect, it } from 'vitest';
import { checkSetupInput, codeMatches, noteWrongCode, resetWrongCodes, setupCode, tooManyWrongCodes } from './first-setup';

describe('creating the first account from the browser', () => {
  beforeEach(() => resetWrongCodes());
  it('is off without a setup code of real length', () => {
    expect(setupCode({})).toBeNull();
    expect(setupCode({ IA_SETUP_CODE: 'short' })).toBeNull();
    expect(setupCode({ IA_SETUP_CODE: ' abcdefghijklmnop ' })).toBe('abcdefghijklmnop');
  });
  it('compares the code exactly', () => {
    expect(codeMatches('abcdefghijklmnop', 'abcdefghijklmnop')).toBe(true);
    expect(codeMatches('abcdefghijklmnoP', 'abcdefghijklmnop')).toBe(false);
    expect(codeMatches('', 'abcdefghijklmnop')).toBe(false);
  });
  it('checks the email address and password', () => {
    expect(checkSetupInput({ email: 'nope', password: 'x'.repeat(12) })).toMatch(/email/);
    expect(checkSetupInput({ email: 'a@b.example', password: 'short' })).toMatch(/12 characters/);
    expect(checkSetupInput({ email: 'a@b.example', password: 'x'.repeat(129) })).toMatch(/too long/);
    expect(checkSetupInput({ email: ' A@B.example ', password: 'x'.repeat(12) })).toEqual({
      email: 'a@b.example', password: 'x'.repeat(12), name: 'a',
    });
  });
  it('stops taking codes after five wrong ones in ten minutes', () => {
    for (let i = 0; i < 5; i++) {
      expect(tooManyWrongCodes(1000)).toBe(false);
      noteWrongCode(1000);
    }
    expect(tooManyWrongCodes(2000)).toBe(true);
    expect(tooManyWrongCodes(1000 + 10 * 60_000 + 1)).toBe(false);
  });
});
