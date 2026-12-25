import { describe, expect, it, vi } from 'vitest';
import { prepareAccountDeletion, wasRecentlyDeleted } from './account-delete';

function db(user: { role: string; username: string | null } | null, admins = 1) {
  const upsert = vi.fn();
  const marks: { identifier: string; expiresAt: Date }[] = [];
  return {
    upsert,
    marks,
    prisma: {
      user: {
        findUnique: async () => (user ? { ...user, email: 'Ada@Example.test' } : null),
        // `admins` people hold the asked-for role, except that there is no owner unless the
        // account under test is one.
        count: async ({ where }: { where: { role: string } }) =>
          where.role === 'owner' && user?.role !== 'owner' ? 0 : admins,
      },
      retiredHandle: { upsert },
      verification: {
        create: async ({ data }: { data: { identifier: string; expiresAt: Date } }) => void marks.push(data),
        findFirst: async ({ where }: { where: { identifier: string; expiresAt: { gt: Date } } }) =>
          marks.find((m) => m.identifier === where.identifier && m.expiresAt > where.expiresAt.gt) ?? null,
      },
    } as never,
  };
}

describe('before an account deletes itself', () => {
  it('the only administrator is refused, and nothing is changed', async () => {
    const { prisma, upsert } = db({ role: 'admin', username: 'boss' }, 1);
    expect(await prepareAccountDeletion('u', prisma)).toMatch(/only administrator/);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('one of several administrators may go', async () => {
    expect(await prepareAccountDeletion('u', db({ role: 'admin', username: null }, 2).prisma)).toBeNull();
    expect(await prepareAccountDeletion('u', db({ role: 'owner', username: null }, 1).prisma)).toMatch(/only owner/);
    expect(await prepareAccountDeletion('u', db({ role: 'owner', username: null }, 2).prisma)).toBeNull();
  });

  it('the address of their page is retired so nobody else can take it', async () => {
    const { prisma, upsert } = db({ role: 'uploader', username: 'ada' });
    expect(await prepareAccountDeletion('u', prisma)).toBeNull();
    expect(upsert).toHaveBeenCalledWith({
      where: { handle: 'ada' },
      create: { handle: 'ada', userId: 'u' },
      update: {},
    });
  });

  it('an account without a page address needs nothing', async () => {
    const { prisma, upsert } = db({ role: 'viewer', username: null });
    expect(await prepareAccountDeletion('u', prisma)).toBeNull();
    expect(upsert).not.toHaveBeenCalled();
  });
});

describe('an address whose account was just deleted', () => {
  it('cannot be registered again for a day, however it is written; then it can', async () => {
    const { prisma, marks } = db({ role: 'uploader', username: null });
    expect(await wasRecentlyDeleted('ada@example.test', prisma)).toBe(false);
    await prepareAccountDeletion('u', prisma);
    expect(marks[0]?.identifier).not.toContain('example'); // a fingerprint, not the address
    expect(await wasRecentlyDeleted(' ADA@example.test ', prisma)).toBe(true);
    expect(await wasRecentlyDeleted('someone@else.test', prisma)).toBe(false);
    const later = new Date(Date.now() + 25 * 3_600_000);
    expect(await wasRecentlyDeleted('ada@example.test', prisma, later)).toBe(false);
  });

  it('a refused deletion leaves no mark', async () => {
    const { prisma, marks } = db({ role: 'admin', username: null }, 1);
    await prepareAccountDeletion('u', prisma);
    expect(marks).toHaveLength(0);
  });
});
