/**
 * Item flag (report) persistence — SERVER ONLY (imports the Prisma client). A flag is a
 * moderation report: it is stored as a `Takedown` row (status=open) for a moderator to triage,
 * reusing the existing moderation model rather than adding a new table. Written by the same-origin
 * `/api/flag` route, which requires a signed-in session (so flags are attributable and not an
 * anonymous write-spam vector).
 */
import { getPrisma } from '@ia-foss/db';
import type { PrismaClient } from '@ia-foss/db';
import { resolveAddableItemId, resolveItemId } from './favorites';
import type { FlagReason } from './flag-reasons';

export { FLAG_REASONS, isFlagReason } from './flag-reasons';
export type { FlagReason } from './flag-reasons';

export type FlagOutcome = 'recorded' | 'duplicate' | 'no-item';

/**
 * Record a flag for `identifier` with `reason` by the signed-in user. Idempotent per
 * (user, item, reason): a user who flags the same item for the same reason again does not pile up
 * duplicate open reports. Returns 'no-item' when the identifier is unknown to this instance.
 */
export async function recordFlag(
  {
    userId,
    reporterEmail,
    identifier,
    reason,
  }: { userId: string; reporterEmail?: string | null; identifier: string; reason: FlagReason },
  prisma: PrismaClient = getPrisma(),
): Promise<FlagOutcome> {
  const itemId = await resolveAddableItemId(identifier, userId, prisma);
  if (!itemId) return 'no-item';

  const existing = await prisma.takedown.findFirst({
    where: { itemId, reason, actor: userId, status: 'open' },
    select: { id: true },
  });
  if (existing) return 'duplicate';

  await prisma.takedown.create({
    data: {
      itemId,
      target: identifier,
      reason,
      actor: userId,
      reporterEmail: reporterEmail ?? null,
    },
  });
  return 'recorded';
}
