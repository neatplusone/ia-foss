import { describe, expect, it } from 'vitest';
import {
  USERNAME_MAX,
  USERNAME_MIN,
  USERNAME_PATTERN,
  normalizeUsername,
  validateUsername,
} from './username';

describe('normalizeUsername', () => {
  it('trims and lowercases', () => {
    expect(normalizeUsername('  Ada_Lovelace ')).toBe('ada_lovelace');
    expect(normalizeUsername('BOB123')).toBe('bob123');
  });
});

describe('validateUsername', () => {
  it('accepts a well-formed handle (letter start, letters/digits/_)', () => {
    expect(validateUsername('ada')).toBeNull();
    expect(validateUsername('ada_lovelace')).toBeNull();
    expect(validateUsername('bob123')).toBeNull();
    expect(validateUsername('a_b_c')).toBeNull();
  });

  it('normalizes before validating (case + whitespace do not matter)', () => {
    expect(validateUsername('  Ada_Lovelace ')).toBeNull();
    expect(validateUsername('BOB')).toBeNull();
  });

  it('rejects a handle that is too short or too long', () => {
    expect(validateUsername('ab')).toMatch(new RegExp(`${USERNAME_MIN}`));
    expect(validateUsername('a'.repeat(USERNAME_MAX + 1))).toMatch(new RegExp(`${USERNAME_MAX}`));
  });

  it('rejects a leading digit', () => {
    expect(validateUsername('1ab')).toMatch(/start with a letter/i);
    expect(validateUsername('42fish')).toMatch(/start with a letter/i);
  });

  it('rejects a leading underscore', () => {
    expect(validateUsername('_ab')).toMatch(/underscore/i);
  });

  it('rejects disallowed characters (spaces, punctuation, hyphen, unicode)', () => {
    expect(validateUsername('ada lovelace')).not.toBeNull();
    expect(validateUsername('ada-lovelace')).not.toBeNull();
    expect(validateUsername('ada.lovelace')).not.toBeNull();
    expect(validateUsername('adá')).not.toBeNull();
    expect(validateUsername('ada!')).not.toBeNull();
  });

  it('exactly MIN and MAX length are accepted', () => {
    expect(validateUsername('a'.repeat(USERNAME_MIN))).toBeNull();
    expect(validateUsername('a'.repeat(USERNAME_MAX))).toBeNull();
  });

  it('the exported pattern matches only normalized handles', () => {
    expect(USERNAME_PATTERN.test('ada_lovelace')).toBe(true);
    expect(USERNAME_PATTERN.test('Ada')).toBe(false); // uppercase not allowed (normalize first)
    expect(USERNAME_PATTERN.test('1ab')).toBe(false);
  });
});

describe('reserved names', () => {
  it('refuses names that read as the people who run the archive, in any letter case', () => {
    for (const name of ['admin', 'Moderator', ' SUPPORT ', 'root', 'internet_archive']) {
      expect(validateUsername(name)).toMatch(/reserved/i);
    }
    expect(validateUsername('administrator_fan')).toBeNull();
  });
});
