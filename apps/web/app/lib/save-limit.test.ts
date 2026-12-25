import { describe, expect, it } from 'vitest';
import { saveAccess, saveDailyLimit, saveGuestDailyLimit, saveRule, visitorKey } from './save-limit';

describe('daily page-saving allowance', () => {
  it('is 200 / 50 on a public archive and unlimited on a private one unless set', () => {
    expect(saveDailyLimit({ IA_MODE: 'public' })).toBe(200);
    expect(saveGuestDailyLimit({ IA_MODE: 'public' })).toBe(50);
    expect(saveDailyLimit({ IA_MODE: 'self-host' })).toBe(0);
    expect(saveGuestDailyLimit({})).toBe(0);
  });

  it('follows the settings, where 0 switches a limit off', () => {
    expect(saveDailyLimit({ IA_MODE: 'public', IA_SAVE_DAILY_LIMIT: '0' })).toBe(0);
    expect(saveDailyLimit({ IA_MODE: 'self-host', IA_SAVE_DAILY_LIMIT: ' 25 ' })).toBe(25);
    expect(saveDailyLimit({ IA_MODE: 'public', IA_SAVE_DAILY_LIMIT: 'lots' })).toBe(200);
    expect(saveGuestDailyLimit({ IA_MODE: 'public', IA_SAVE_DAILY_LIMIT_GUEST: '5' })).toBe(5);
  });
});

describe('who may save pages', () => {
  it('is anyone unless the archive says otherwise', () => {
    expect(saveAccess({})).toBe('anyone');
    expect(saveAccess({ IA_SAVE_ACCESS: ' Members ' })).toBe('members');
    expect(saveAccess({ IA_SAVE_ACCESS: 'nonsense' })).toBe('anyone');
  });

  it('anyone: visitors and members may, each with their own allowance', () => {
    const env = { IA_MODE: 'public' };
    expect(saveRule(null, env)).toEqual({ allowed: true, dailyLimit: 50, paced: true });
    expect(saveRule('viewer', env)).toEqual({ allowed: true, dailyLimit: 50, paced: true });
    expect(saveRule('uploader', env)).toEqual({ allowed: true, dailyLimit: 200, paced: true });
  });

  it('members: a visitor is asked to sign in', () => {
    const env = { IA_SAVE_ACCESS: 'members' };
    expect(saveRule(null, env)).toMatchObject({ allowed: false, reason: expect.stringMatching(/Sign in/) });
    expect(saveRule('viewer', env).allowed).toBe(false);
    expect(saveRule('uploader', env).allowed).toBe(true);
  });

  it('staff: only moderators and administrators, who are never limited', () => {
    const env = { IA_SAVE_ACCESS: 'staff', IA_MODE: 'public' };
    expect(saveRule('uploader', env).allowed).toBe(false);
    expect(saveRule(null, env).allowed).toBe(false);
    expect(saveRule('moderator', env)).toEqual({ allowed: true, dailyLimit: 0, paced: false });
    expect(saveRule('admin', {})).toEqual({ allowed: true, dailyLimit: 0, paced: false });
  });
});

describe('how a visitor without an account is counted', () => {
  it('an IPv4 address counts as itself', () => {
    expect(visitorKey('203.0.113.9')).toBe('visitor:203.0.113.9');
    expect(visitorKey('::ffff:203.0.113.9')).toBe('visitor:203.0.113.9');
  });

  it('every address in one IPv6 network counts as the same visitor', () => {
    const a = visitorKey('2001:db8:12:3400:aaaa:bbbb:cccc:dddd');
    expect(a).toBe('visitor:2001:db8:12:3400::/64');
    expect(visitorKey('2001:0DB8:0012:3400::1')).toBe(a);
    expect(visitorKey('2001:db8:12:3401::1')).not.toBe(a);
    expect(visitorKey('2001:db8::1')).toBe('visitor:2001:db8:0:0::/64');
  });

  it('an unknown address shares one allowance rather than getting none', () => {
    expect(visitorKey(undefined)).toBe('visitor:unknown');
    expect(visitorKey('')).toBe('visitor:unknown');
  });
});
