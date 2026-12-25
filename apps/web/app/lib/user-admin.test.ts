import { beforeEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@ia-foss/db';
import { changeAccount, newPasswordByAdmin } from './user-admin';

/** A tiny in-memory stand-in for the four tables changeAccount touches. */
function fake(users: Array<{ id: string; role: string; email: string; mayImport?: boolean }>) {
  const rows = new Map(users.map((u) => [u.id, { mayImport: false, ...u }]));
  const audit: Array<{ action: string; target: string; detail: Record<string, unknown> }> = [];
  const signedOut: string[] = [];
  const hashes = new Map<string, string>([['u1', 'old-hash']]);
  const linksDropped: string[] = [];
  const tx = {
    account: {
      updateMany: async ({ where, data }: { where: { userId: string }; data: { password: string } }) => {
        if (!hashes.has(where.userId)) return { count: 0 };
        hashes.set(where.userId, data.password);
        return { count: 1 };
      },
      create: async ({ data }: { data: { userId: string; password: string } }) => void hashes.set(data.userId, data.password),
    },
    verification: { deleteMany: async ({ where }: { where: { value: string } }) => void linksDropped.push(where.value) },
    $executeRaw: async () => 1,
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const row = rows.get(where.id);
        return row ? { ...row } : null; // a read is a snapshot, as from a database
      },
      count: async ({ where }: { where: { role: string } }) =>
        [...rows.values()].filter((u) => u.role === where.role).length,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        Object.assign(rows.get(where.id)!, data);
      },
    },
    auditLog: { create: async ({ data }: { data: (typeof audit)[number] }) => void audit.push(data) },
    session: { deleteMany: async ({ where }: { where: { userId: string } }) => void signedOut.push(where.userId) },
  };
  const prisma = { $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) } as unknown as PrismaClient;
  return { prisma, rows, audit, signedOut, hashes, linksDropped };
}

let db: ReturnType<typeof fake>;
beforeEach(() => {
  db = fake([
    { id: 'o1', role: 'owner', email: 'owner@x' },
    { id: 'a1', role: 'admin', email: 'admin@x' },
    { id: 'a2', role: 'admin', email: 'admin2@x' },
    { id: 'm1', role: 'moderator', email: 'mod@x' },
    { id: 'u1', role: 'uploader', email: 'member@x' },
  ]);
});

describe('changing accounts from the Users screen', () => {
  it('an owner makes a member an administrator, and it is recorded', async () => {
    expect(await changeAccount('o1', 'u1', { role: 'admin' }, db.prisma)).toEqual({ ok: true, changed: true });
    expect(db.rows.get('u1')!.role).toBe('admin');
    expect(db.audit).toEqual([
      expect.objectContaining({
        action: 'account.role',
        target: 'u1',
        detail: expect.objectContaining({ from: 'uploader', to: 'admin', by: 'owner@x' }),
      }),
    ]);
  });

  it('a new administrator cannot demote the owner, another administrator, or promote anyone to one', async () => {
    for (const [target, role] of [['o1', 'uploader'], ['a2', 'uploader'], ['u1', 'admin'], ['u1', 'owner']] as const) {
      const res = await changeAccount('a1', target, { role }, db.prisma);
      expect(res).toMatchObject({ ok: false, status: 403 });
    }
    expect(db.rows.get('o1')!.role).toBe('owner');
    expect(db.rows.get('a2')!.role).toBe('admin');
    expect(db.audit).toHaveLength(0);
  });

  it('an administrator cannot give or take the import permission of an administrator either', async () => {
    expect(await changeAccount('a1', 'a2', { mayImport: true }, db.prisma)).toMatchObject({ ok: false, status: 403 });
  });

  it('an administrator manages ordinary accounts', async () => {
    expect(await changeAccount('a1', 'u1', { role: 'moderator', mayImport: true }, db.prisma)).toMatchObject({ ok: true });
    expect(db.rows.get('u1')).toMatchObject({ role: 'moderator', mayImport: true });
    expect(db.audit.map((a) => a.action)).toEqual(['account.role', 'account.may_import']);
  });

  it('nobody changes their own role; moderators and members change nothing', async () => {
    expect(await changeAccount('o1', 'o1', { role: 'admin' }, db.prisma)).toMatchObject({ ok: false });
    expect(await changeAccount('m1', 'u1', { role: 'moderator' }, db.prisma)).toMatchObject({ ok: false, status: 403 });
    expect(await changeAccount('u1', 'u1', { role: 'owner' }, db.prisma)).toMatchObject({ ok: false, status: 403 });
  });

  it('there can be several owners, and one owner can step another down', async () => {
    expect(await changeAccount('o1', 'a1', { role: 'owner' }, db.prisma)).toMatchObject({ ok: true });
    expect(await changeAccount('a1', 'o1', { role: 'admin' }, db.prisma)).toMatchObject({ ok: true });
    expect(db.rows.get('o1')!.role).toBe('admin');
    // and the one who stepped down can no longer undo it
    expect(await changeAccount('o1', 'a1', { role: 'admin' }, db.prisma)).toMatchObject({ ok: false, status: 403 });
  });

  it('someone who stops being staff is signed out; a change to the same value does nothing', async () => {
    await changeAccount('o1', 'a2', { role: 'uploader' }, db.prisma);
    expect(db.signedOut).toEqual(['a2']);
    expect(await changeAccount('o1', 'm1', { role: 'moderator' }, db.prisma)).toEqual({ ok: true, changed: false });
  });

  it('a missing account is reported', async () => {
    expect(await changeAccount('o1', 'gone', { role: 'admin' }, db.prisma)).toMatchObject({ ok: false, status: 404 });
  });
});

describe('making a new password for someone who cannot get in', () => {
  it('stores only a hash, signs the person out, drops waiting links, and records it', async () => {
    const res = await newPasswordByAdmin('a1', 'u1', db.prisma);
    if (!res.ok) throw new Error(res.error);
    expect(res.email).toBe('member@x');
    expect(res.password).toMatch(/^[a-zA-Z2-9]{5}(-[a-zA-Z2-9]{5}){3}$/);
    const stored = db.hashes.get('u1')!;
    expect(stored).not.toBe('old-hash');
    expect(stored).not.toContain(res.password);
    expect(db.signedOut).toEqual(['u1']);
    expect(db.linksDropped).toEqual(['u1']);
    expect(db.audit).toEqual([
      expect.objectContaining({ action: 'account.password-reset', target: 'u1', detail: expect.objectContaining({ by: 'admin@x' }) }),
    ]);
    expect(JSON.stringify(db.audit)).not.toContain(res.password);
  });

  it('gives an account that had no password one', async () => {
    expect(await newPasswordByAdmin('o1', 'm1', db.prisma)).toMatchObject({ ok: true });
    expect(db.hashes.has('m1')).toBe(true);
  });

  it('is refused for one\u2019s own account, for staff above, and to anyone who is not staff', async () => {
    expect(await newPasswordByAdmin('o1', 'o1', db.prisma)).toMatchObject({ ok: false, status: 400 });
    expect(await newPasswordByAdmin('a1', 'o1', db.prisma)).toMatchObject({ ok: false, status: 403 });
    expect(await newPasswordByAdmin('a1', 'a2', db.prisma)).toMatchObject({ ok: false, status: 403 });
    expect(await newPasswordByAdmin('m1', 'u1', db.prisma)).toMatchObject({ ok: false, status: 403 });
    expect(await newPasswordByAdmin('u1', 'm1', db.prisma)).toMatchObject({ ok: false, status: 403 });
    expect(await newPasswordByAdmin('o1', 'gone', db.prisma)).toMatchObject({ ok: false, status: 404 });
    expect(db.audit).toEqual([]);
    expect(db.signedOut).toEqual([]);
  });
});
