import type { PrismaClient } from '@ia-foss/db';
import { getPrisma } from '@ia-foss/db';
import { createHash } from 'node:crypto';

/**
 * Last checks before an account deletes itself. Returns a sentence to show the person when the
 * deletion must not go ahead, otherwise null.
 *
 * - The only administrator cannot delete themselves: nobody could run the archive afterwards.
 * - The address of their page (@name) is retired, never handed to anyone else — an old link
 *   must not start showing a different person.
 *
 * What they uploaded is NOT touched: items stay, without an account behind them.
 */
export async function prepareAccountDeletion(
  userId: string,
  prisma: PrismaClient = getPrisma(),
): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { role: true, username: true, email: true },
  });
  if (!user) return null;
  // The archive must keep someone who can run it: its last owner stays — or, on an archive that
  // has no owner at all, its last administrator.
  const owners = await prisma.user.count({ where: { role: 'owner' } });
  if (user.role === 'owner' && owners <= 1) {
    return 'You are the only owner of this archive. Make someone else an owner before deleting your account.';
  }
  if (user.role === 'admin' && owners === 0) {
    const admins = await prisma.user.count({ where: { role: 'admin' } });
    if (admins <= 1) {
      return 'You are the only administrator of this archive. Make someone else an administrator before deleting your account.';
    }
  }
  // Remember (as a fingerprint, not the address itself) that this address just lost its account,
  // so it cannot be registered again while old mail links are still valid. See wasRecentlyDeleted.
  await prisma.verification.create({
    data: {
      identifier: deletedMark(user.email),
      value: 'deleted',
      expiresAt: new Date(Date.now() + DELETED_HOLD_HOURS * 3_600_000),
    },
  });
  if (user.username) {
    await prisma.retiredHandle.upsert({
      where: { handle: user.username },
      create: { handle: user.username, userId },
      update: {},
    });
  }
  return null;
}

/** Hours an email address stays unavailable after its account was deleted. */
export const DELETED_HOLD_HOURS = 24;

function deletedMark(email: string): string {
  return `deleted-email:${createHash('sha256').update(email.trim().toLowerCase()).digest('hex')}`;
}

/** Whether an account with this email address was deleted within {@link DELETED_HOLD_HOURS}. */
export async function wasRecentlyDeleted(
  email: string,
  prisma: PrismaClient = getPrisma(),
  now: Date = new Date(),
): Promise<boolean> {
  if (!email.trim()) return false;
  const row = await prisma.verification.findFirst({
    where: { identifier: deletedMark(email), expiresAt: { gt: now } },
    select: { id: true },
  });
  return Boolean(row);
}
