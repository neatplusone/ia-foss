/**
 * The Users screen: list accounts, change a role, give or take the import permission, confirm an
 * account whose address could not be confirmed by mail. SERVER ONLY.
 *
 * Every change runs under one lock shared by all account administration, re-reads the person
 * acting and the account acted on inside it, applies the shared rules (core role-rules), and
 * writes the audit record in the same transaction — so two owners acting at once cannot both
 * succeed on stale information, and no change exists without its record.
 */
import { getPrisma } from '@ia-foss/db';
import type { PrismaClient } from '@ia-foss/db';
import { formatStorageSize } from './api';
import { accountChangeProblem, isStaffRole, roleChangeProblem } from '@ia-foss/core';
import { provisionVerifiedUser } from './keypair';
import { makePassword } from './account-create';
import { hashPassword } from './first-setup';

export interface UserRow {
  id: string;
  name: string;
  email: string;
  handle: string | null;
  role: string;
  mayImport: boolean;
  verified: boolean;
  joined: string;
  /** Size of the items this account uploaded, ready to show ("1.2 GB", or a dash for none). */
  uploads: string;
}

export const USERS_PAGE = 50;

export async function listUsers(
  q: string,
  page: number,
  prisma: PrismaClient = getPrisma(),
): Promise<{ users: UserRow[]; total: number; counts: Record<string, number> }> {
  const needle = q.trim().slice(0, 100);
  const where = needle
    ? {
        OR: [
          { email: { contains: needle, mode: 'insensitive' as const } },
          { name: { contains: needle, mode: 'insensitive' as const } },
          { username: { contains: needle.replace(/^@/, ''), mode: 'insensitive' as const } },
        ],
      }
    : {};
  const [rows, total, grouped] = await Promise.all([
    prisma.user.findMany({
      where,
      // the people running the archive first (the enum is declared owner, admin, moderator, …)
      orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
      skip: Math.max(0, page) * USERS_PAGE,
      take: USERS_PAGE,
      select: {
        id: true, name: true, email: true, username: true, role: true,
        mayImport: true, emailVerified: true, createdAt: true,
      },
    }),
    prisma.user.count({ where }),
    prisma.user.groupBy({ by: ['role'], _count: { _all: true } }),
  ]);
  const used = await import('./storage-usage')
    .then((m) => m.uploadBytesFor(rows.map((u) => u.id), prisma))
    .catch(() => ({}) as Record<string, number>);
  return {
    users: rows.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      handle: u.username,
      role: u.role,
      mayImport: u.mayImport,
      verified: u.emailVerified,
      joined: u.createdAt.toISOString().slice(0, 10),
      uploads: (used[u.id] ?? 0) > 0 ? formatStorageSize(used[u.id] ?? 0) : '–',
    })),
    total,
    counts: Object.fromEntries(grouped.map((g) => [g.role, g._count._all])),
  };
}

export interface AccountChange {
  role?: string;
  mayImport?: boolean;
}

export type ChangeResult = { ok: true; changed: boolean } | { ok: false; error: string; status: number };

/** One lock for every change to who runs the archive (role changes here and in the CLI). */
const LOCK = 'account-admin';

export async function changeAccount(
  actorId: string,
  targetId: string,
  change: AccountChange,
  prisma: PrismaClient = getPrisma(),
): Promise<ChangeResult> {
  try {
    return await changeAccountTx(actorId, targetId, change, prisma);
  } catch (err) {
    return refusal(err);
  }
}

/** What to tell the person when the database turned a change away. Anything else is thrown on. */
function refusal(err: unknown): ChangeResult {
  // The database refused (the last owner), or two changes to the same account collided and
  // one was turned away. Either way nothing was changed.
  const message = err instanceof Error ? err.message : '';
  if (/only owner/i.test(message)) {
    return { ok: false, error: 'This is the only owner. Make someone else an owner first.', status: 403 };
  }
  if (/deadlock|40P01|P2034/i.test(message + String((err as { code?: string })?.code ?? ''))) {
    return { ok: false, error: 'That account was being changed by someone else. Please try again.', status: 409 };
  }
  throw err;
}

/**
 * Confirm an account's email address on its owner's behalf: what opening the mailed link does,
 * for an archive that cannot send that link. Sets `emailVerified` and nothing else: the address
 * itself is never touched, and there is no way to pass one in. Same lock, same rule about who
 * may change whom, and the record is written in the same transaction. Confirming an account
 * that is already confirmed changes nothing and records nothing.
 *
 * Afterwards the account gets what the mailed link would have given it (its upload keys, and
 * member instead of "not verified"). If that step fails the confirmation still stands, and it
 * is tried again the next time the person signs in (see auth.ts).
 */
export async function confirmAccount(
  actorId: string,
  targetId: string,
  prisma: PrismaClient = getPrisma(),
  provision: (userId: string, prisma: PrismaClient) => Promise<unknown> = provisionVerifiedUser,
): Promise<ChangeResult> {
  let result: ChangeResult;
  try {
    result = await prisma.$transaction(async (tx): Promise<ChangeResult> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${LOCK}, 0))`;
      const pick = { id: true, role: true, email: true, emailVerified: true } as const;
      const actor = await tx.user.findUnique({ where: { id: actorId }, select: pick });
      const target = await tx.user.findUnique({ where: { id: targetId }, select: pick });
      if (!actor) return { ok: false, error: 'You must be signed in.', status: 401 };
      if (!target) return { ok: false, error: 'That account no longer exists.', status: 404 };

      const basic = accountChangeProblem(actor, target);
      if (basic) return { ok: false, error: basic, status: 403 };
      if (target.emailVerified) return { ok: true, changed: false };

      await tx.user.update({ where: { id: target.id }, data: { emailVerified: true } });
      await tx.auditLog.create({
        data: {
          actor: actor.id,
          action: 'account.confirm',
          target: target.id,
          detail: { email: target.email, by: actor.email, source: 'ui' },
        },
      });
      return { ok: true, changed: true };
    });
  } catch (err) {
    return refusal(err);
  }
  if (result.ok && result.changed) {
    try {
      await provision(targetId, prisma);
    } catch (err) {
      console.error(`[admin] upload keys not made yet for the confirmed account ${targetId}:`, err);
    }
  }
  return result;
}

export type NewPasswordResult =
  | { ok: true; email: string; password: string }
  | { ok: false; error: string; status: number };

/**
 * Make a new password for someone who cannot get in, on an archive that sends no mail (or when
 * the person has lost the mailbox too). The password is made here, returned once for the
 * administrator to pass on, and stored only as its hash; none can be passed in. The person is
 * signed out everywhere and any password link still waiting stops working, so whoever had the
 * old password or an old link is out. Same lock, same rule about who may change whom as every
 * other account change, and the record is written in the same transaction.
 *
 * Not for one's own account: that is changed in Account settings, where the current password
 * is asked for.
 */
export async function newPasswordByAdmin(
  actorId: string,
  targetId: string,
  prisma: PrismaClient = getPrisma(),
): Promise<NewPasswordResult> {
  const password = makePassword();
  const hash = await hashPassword(password);
  try {
    return await prisma.$transaction(async (tx): Promise<NewPasswordResult> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${LOCK}, 0))`;
      const pick = { id: true, role: true, email: true } as const;
      const actor = await tx.user.findUnique({ where: { id: actorId }, select: pick });
      const target = await tx.user.findUnique({ where: { id: targetId }, select: pick });
      if (!actor) return { ok: false, error: 'You must be signed in.', status: 401 };
      if (!target) return { ok: false, error: 'That account no longer exists.', status: 404 };
      const basic = accountChangeProblem(actor, target);
      if (basic) return { ok: false, error: basic, status: 403 };
      if (actor.id === target.id) {
        return { ok: false, error: 'Change your own password in Account settings.', status: 400 };
      }
      const set = await tx.account.updateMany({
        where: { userId: target.id, providerId: 'credential' },
        data: { password: hash },
      });
      if (set.count === 0) {
        await tx.account.create({
          data: { userId: target.id, accountId: target.id, providerId: 'credential', password: hash },
        });
      }
      await tx.session.deleteMany({ where: { userId: target.id } });
      await tx.verification.deleteMany({
        where: { identifier: { startsWith: 'reset-password:' }, value: target.id },
      });
      await tx.auditLog.create({
        data: {
          actor: actor.id,
          action: 'account.password-reset',
          target: target.id,
          detail: { email: target.email, by: actor.email, source: 'ui' },
        },
      });
      return { ok: true, email: target.email, password };
    });
  } catch (err) {
    const refused = refusal(err);
    return refused.ok ? { ok: false, error: 'That could not be done. Please try again.', status: 500 } : refused;
  }
}

async function changeAccountTx(
  actorId: string,
  targetId: string,
  change: AccountChange,
  prisma: PrismaClient,
): Promise<ChangeResult> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${LOCK}, 0))`;
    const pick = { id: true, role: true, email: true, mayImport: true } as const;
    const actor = await tx.user.findUnique({ where: { id: actorId }, select: pick });
    const target = await tx.user.findUnique({ where: { id: targetId }, select: pick });
    if (!actor) return { ok: false, error: 'You must be signed in.', status: 401 };
    if (!target) return { ok: false, error: 'That account no longer exists.', status: 404 };

    const basic = accountChangeProblem(actor, target);
    if (basic) return { ok: false, error: basic, status: 403 };

    let changed = false;
    if (change.role !== undefined && change.role !== target.role) {
      const owners = await tx.user.count({ where: { role: 'owner' } });
      const problem = roleChangeProblem(actor, target, change.role, owners);
      if (problem) return { ok: false, error: problem, status: 403 };
      await tx.user.update({ where: { id: target.id }, data: { role: change.role as never } });
      await tx.auditLog.create({
        data: {
          actor: actor.id,
          action: 'account.role',
          target: target.id,
          detail: { email: target.email, by: actor.email, from: target.role, to: change.role, source: 'ui' },
        },
      });
      // Someone who stops being staff is signed out everywhere: an open staff screen must not
      // keep working on a tab left open.
      if (isStaffRole(target.role) && !isStaffRole(change.role)) {
        await tx.session.deleteMany({ where: { userId: target.id } });
      }
      changed = true;
    }
    if (change.mayImport !== undefined && change.mayImport !== target.mayImport) {
      await tx.user.update({ where: { id: target.id }, data: { mayImport: change.mayImport } });
      await tx.auditLog.create({
        data: {
          actor: actor.id,
          action: 'account.may_import',
          target: target.id,
          detail: { email: target.email, by: actor.email, to: change.mayImport, source: 'ui' },
        },
      });
      changed = true;
    }
    return { ok: true, changed };
  });
}
