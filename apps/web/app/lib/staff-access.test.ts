import { describe, expect, it, vi } from 'vitest';
vi.mock('./roles', () => ({ getPrincipal: vi.fn() }));
import { staffAccess } from './staff-access';

function db(item: { visibility: string; createdById: string | null } | null) {
  const create = vi.fn();
  return { create, prisma: { item: { findUnique: async () => item }, auditLog: { create } } as never };
}
const who = (role: string, userId = 'staff1') => ({ userId, role, email: null }) as never;
const PRIVATE = { visibility: 'private', createdById: 'owner1' };

describe('staff opening someone else\'s private item', () => {
  it('is offered to moderators and administrators, and nothing is recorded until they ask', async () => {
    const { prisma, create } = db(PRIVATE);
    expect(await staffAccess('it', false, prisma, who('moderator'))).toEqual({ offer: true, granted: false });
    expect(await staffAccess('it', false, prisma, who('admin'))).toEqual({ offer: true, granted: false });
    expect(create).not.toHaveBeenCalled();
  });

  it('asking grants it and writes who, what and which role to the audit log', async () => {
    const { prisma, create } = db(PRIVATE);
    expect(await staffAccess('it', true, prisma, who('admin'))).toEqual({ offer: true, granted: true });
    expect(create).toHaveBeenCalledWith({
      data: { actor: 'staff1', action: 'staff.private_files.open', target: 'it', detail: { role: 'admin' } },
    });
  });

  it('is never offered to anyone else, even when they ask', async () => {
    for (const p of [null, who('uploader'), who('viewer')]) {
      const { prisma, create } = db(PRIVATE);
      expect(await staffAccess('it', true, prisma, p)).toEqual({ offer: false, granted: false });
      expect(create).not.toHaveBeenCalled();
    }
  });

  it('does not apply to public items, missing items, or their own private item', async () => {
    expect((await staffAccess('it', true, db({ visibility: 'public', createdById: 'o' }).prisma, who('admin'))).granted).toBe(false);
    expect((await staffAccess('it', true, db(null).prisma, who('admin'))).granted).toBe(false);
    const own = db({ visibility: 'private', createdById: 'staff1' });
    expect(await staffAccess('it', true, own.prisma, who('admin'))).toEqual({ offer: false, granted: false });
    expect(own.create).not.toHaveBeenCalled();
  });
});
