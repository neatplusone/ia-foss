/**
 * Whose web import is whose. SERVER ONLY.
 *
 * The web archive keeps imports without a name attached, so the record of who started one is
 * this archive's activity log (`web.import`, target = the import's id). Owners and administrators
 * see and stop every import; someone who was only given the import permission sees and stops
 * their own.
 */
import { getPrisma } from '@ia-foss/db';
import type { PrismaClient } from '@ia-foss/db';
import { ADMIN_ROLES, hasRole, type Principal } from './roles';

const ACTION = 'web.import';

export const seesAllImports = (p: Principal): boolean => hasRole(p.role, ADMIN_ROLES);

export async function recordImportStart(
  principal: Principal,
  jobId: string,
  site: string,
  prisma: PrismaClient = getPrisma(),
): Promise<void> {
  await prisma.auditLog.create({
    data: { actor: principal.userId, action: ACTION, target: jobId, detail: { site: site.slice(0, 300) } },
  });
}

/** The ids of the imports this person started (most recent first, bounded). */
export async function ownImportIds(userId: string, prisma: PrismaClient = getPrisma()): Promise<Set<string>> {
  const rows = await prisma.auditLog.findMany({
    where: { actor: userId, action: ACTION },
    orderBy: { createdAt: 'desc' },
    take: 500,
    select: { target: true },
  });
  return new Set(rows.map((r) => r.target).filter((t): t is string => typeof t === 'string'));
}

export async function startedBy(userId: string, jobId: string, prisma: PrismaClient = getPrisma()): Promise<boolean> {
  return (await prisma.auditLog.count({ where: { actor: userId, action: ACTION, target: jobId } })) > 0;
}

/** Keep only the listed imports this person may see. */
export function onlyOwn<T extends { id?: unknown }>(jobs: T[], own: Set<string>): T[] {
  return jobs.filter((j) => typeof j.id === 'string' && own.has(j.id));
}
