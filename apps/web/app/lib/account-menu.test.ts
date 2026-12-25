import { describe, expect, it } from 'vitest';
import { accountMenuItems } from './account-menu';

const labels = (...a: Parameters<typeof accountMenuItems>) => accountMenuItems(...a).map((i) => i.label);

describe('the menu under your name', () => {
  it('leads to your own pages, in archive.org’s order', () => {
    expect(accountMenuItems({ username: 'alice' }, { favoritesEnabled: true, listsEnabled: true })).toEqual([
      { label: 'My uploads', href: '/details/@alice' },
      { label: 'My favorites', href: '/details/@alice?tab=favorites' },
      { label: 'My lists', href: '/details/@alice?tab=lists' },
      { label: 'My collections', href: '/details/@alice?tab=collections' },
      { label: 'My web archives', href: '/details/@alice?tab=web-archive' },
      { label: 'Account settings', href: '/account/settings' },
      { label: 'Log out', href: '/logout' },
    ]);
  });

  it('leaves out favorites and lists where the archive has them switched off', () => {
    expect(labels({ username: 'bob' })).toEqual([
      'My uploads', 'My collections', 'My web archives', 'Account settings', 'Log out',
    ]);
  });

  it('is the same menu for an account with no page address yet, never a broken /details/@ link', () => {
    for (const username of [undefined, null, '', '   ']) {
      const items = accountMenuItems({ username }, { favoritesEnabled: true, listsEnabled: true });
      expect(items.slice(0, 5)).toEqual([
        { label: 'My uploads', href: '/account' },
        { label: 'My favorites', href: '/account?tab=favorites' },
        { label: 'My lists', href: '/account?tab=lists' },
        { label: 'My collections', href: '/account?tab=collections' },
        { label: 'My web archives', href: '/account?tab=web-archive' },
      ]);
      expect(items.every((i) => !i.href.includes('/details/@'))).toBe(true);
    }
  });

  it('shows the staff pages only to staff', () => {
    expect(labels({ username: 'a', role: 'uploader' })).not.toContain('Moderation');
    expect(labels({ username: 'a', role: 'moderator' })).toContain('Moderation');
    expect(labels({ username: 'a', role: 'moderator' })).not.toContain('Administration');
    expect(labels({ username: 'a', role: 'owner' })).toEqual(expect.arrayContaining(['Administration', 'Moderation']));
  });

  it('offers nothing that leads nowhere', () => {
    for (const omitted of ['My loans', 'Get help']) expect(labels({ username: 'alice' })).not.toContain(omitted);
  });
});
