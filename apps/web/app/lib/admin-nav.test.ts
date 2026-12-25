import { describe, expect, it } from 'vitest';
import { adminNavLinks, currentAdminLink } from './admin-nav';

describe('the staff links', () => {
  it('gives owners and administrators every page', () => {
    for (const role of ['owner', 'admin']) {
      expect(adminNavLinks(role).map((l) => l.label)).toEqual(['Users', 'Items', 'Web sites', 'Storage', 'Activity', 'Email', 'Moderation', 'Import']);
    }
  });
  it('gives a moderator only what a moderator may open', () => {
    expect(adminNavLinks('moderator')).toEqual([{ label: 'Moderation', href: '/moderation' }]);
  });
  it('gives nobody else anything', () => {
    for (const role of ['uploader', 'viewer', '', null, undefined, 'root']) expect(adminNavLinks(role)).toEqual([]);
  });
  it('marks the page being shown', () => {
    const links = adminNavLinks('owner');
    expect(currentAdminLink(links, '/admin')).toBe('/admin');
    expect(currentAdminLink(links, '/admin/')).toBe('/admin');
    expect(currentAdminLink(links, '/admin/items')).toBe('/admin/items');
    expect(currentAdminLink(links, '/admin/storage')).toBe('/admin/storage');
    expect(currentAdminLink(links, '/moderation')).toBe('/moderation');
    expect(currentAdminLink(links, '/import')).toBe('/import');
    // A page with no link of its own marks nothing, not "Users".
    expect(currentAdminLink(links, '/admin/something-new')).toBeNull();
    expect(currentAdminLink(links, '/administrator')).toBeNull();
    expect(currentAdminLink(adminNavLinks('moderator'), '/admin/items')).toBeNull();
  });
});
