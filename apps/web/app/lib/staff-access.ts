import { isStaffRole } from '@ia-foss/core';
import type { PrismaClient } from '@ia-foss/db';
import { getPrisma } from '@ia-foss/db';
import { getPrincipal, type Principal } from './roles';

export interface StaffAccess {
  /** This viewer is staff looking at someone else's private item: offer to open its files. */
  offer: boolean;
  /** They asked to, and it has been recorded: links to the files may be given. */
  granted: boolean;
}

const NONE: StaffAccess = { offer: false, granted: false };

/**
 * A moderator or administrator looking at a PRIVATE item that is not theirs.
 *
 * They are allowed to read it — they always were, with their upload key — but a browser link is
 * only given after they explicitly ask (`wanted`), and every such request is written to the audit
 * log with who, which item and when, so that looking into people's private things is never silent.
 * The role comes from the database, never from the request.
 */
export async function staffAccess(
  identifier: string,
  wanted: boolean,
  prisma: PrismaClient = getPrisma(),
  principal?: Principal | null,
): Promise<StaffAccess> {
  const who = principal === undefined ? await getPrincipal(prisma) : principal;
  if (!who || !isStaffRole(who.role)) return NONE;
  const item = await prisma.item.findUnique({
    where: { identifier },
    select: { visibility: true, createdById: true },
  });
  if (!item || item.visibility !== 'private' || item.createdById === who.userId) return NONE;
  if (!wanted) return { offer: true, granted: false };
  await prisma.auditLog.create({
    data: {
      actor: who.userId,
      action: 'staff.private_files.open',
      target: identifier,
      detail: { role: who.role },
    },
  });
  return { offer: true, granted: true };
}
