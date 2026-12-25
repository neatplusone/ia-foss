import { describe, expect, it } from 'vitest';
import { checkKeyInput, mayCheckKeys, sendingEnabled } from './archive-org-account';

describe('a person\'s archive.org keys', () => {
  it('accepts keys as archive.org issues them, trimmed', () => {
    expect(checkKeyInput({ access: ' AbCdEf0123456789 ', secret: 'ZyXwVu9876543210' })).toEqual({ access: 'AbCdEf0123456789', secret: 'ZyXwVu9876543210' });
  });
  it('refuses pasted mistakes without repeating them', () => {
    for (const bad of [{ access: '', secret: 'ZyXwVu9876543210' }, { access: 'has space 12345', secret: 'ZyXwVu9876543210' }, { access: 'a:b\r\nX-Evil: 1', secret: 'ZyXwVu9876543210' }]) {
      const said = checkKeyInput(bad);
      expect(said).toMatch(/access key/);
      expect(said as string).not.toContain('Evil');
    }
    expect(checkKeyInput({ access: 'AbCdEf0123456789', secret: 5 })).toMatch(/secret key/);
  });
  it('can be switched off for the whole archive', () => {
    expect(sendingEnabled({})).toBe(true);
    expect(sendingEnabled({ IA_ARCHIVE_ORG_SEND: 'off' })).toBe(false);
  });
  it('lets one account check keys five times in ten minutes', () => {
    for (let i = 0; i < 5; i++) expect(mayCheckKeys('u-limit', 1000)).toBe(true);
    expect(mayCheckKeys('u-limit', 2000)).toBe(false);
    expect(mayCheckKeys('someone-else', 2000)).toBe(true);
    expect(mayCheckKeys('u-limit', 1000 + 10 * 60_000)).toBe(true);
  });
});
