import { describe, expect, it } from 'vitest';
import { accountHandleFrom, accountJobLabel, looksLikeAccount, whenUtc } from './account-handle';

describe('an archive.org account, as typed into the import field', () => {
  it('accepts the profile link and @name', () => {
    for (const ok of [
      '@some_one', ' @some_one ', 'archive.org/details/@some_one', 'https://archive.org/details/@some_one',
      'http://www.archive.org/details/@some_one', 'https://archive.org/details/@some_one?tab=uploads',
      'https://archive.org/details/@some_one/uploads', 'https://archive.org/details/%40some_one',
    ]) {
      expect(accountHandleFrom(ok), ok).toBe('some_one');
    }
  });

  it('refuses everything else: items, other hosts, anything but account-name characters', () => {
    for (const bad of [
      '', '@', 'some_one', 'archive.org/details/some-item', '@has space', '@a/b', '@a?x=1', '@../etc', '@-lead', '@a%2Fb',
      'https://evil.example/details/@some_one', 'https://archive.org.evil.example/details/@some_one',
      'https://archive.org@evil.example/details/@some_one', 'https://archive.org/download/@some_one',
      '@@double', `@${'a'.repeat(101)}`, '@a&page_target=@b', null, 7,
    ]) {
      expect(accountHandleFrom(bad), String(bad)).toBeNull();
    }
  });

  it('tells an account from an item, so a mistyped account is not looked up as an item', () => {
    expect(looksLikeAccount('@has space')).toBe(true);
    expect(looksLikeAccount('archive.org/details/@x y')).toBe(true);
    expect(looksLikeAccount('archive.org/details/some-item')).toBe(false);
    expect(looksLikeAccount('some-item')).toBe(false);
  });

  it('says how an account import stands in plain words, never "finished" with something missing', () => {
    expect(accountJobLabel({ status: 'done', missing: 0, cutShort: false })).toBe('finished');
    expect(accountJobLabel({ status: 'incomplete', missing: 1200, cutShort: false })).toBe('finished, 1,200 could not be fetched');
    expect(accountJobLabel({ status: 'incomplete', missing: 0, cutShort: true })).toBe('finished, but the list of uploads was not complete');
    expect(accountJobLabel({ status: 'listing', missing: 0, cutShort: false })).toBe('asking archive.org what was uploaded');
    expect(accountJobLabel({ status: 'failed', missing: 0, cutShort: false })).toBe('stopped with problems');
  });

  it('shows times as YYYY-MM-DD and 24 hours', () => {
    expect(whenUtc('2026-11-18T14:05:33.000Z')).toBe('2026-11-18 14:05 UTC');
    expect(whenUtc(null)).toBe('');
  });
});
