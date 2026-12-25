import type { PrismaClient } from '@ia-foss/db';
import { getPrisma } from '@ia-foss/db';
import { normalizeUsername, validateUsername } from './username';

/** Days that must pass between two changes of a page address. */
export const HANDLE_CHANGE_DAYS = 30;

export type HandleResult = { ok: true; changed: boolean } | { ok: false; status: number; error: string };

const TAKEN = 'That name is already taken.';

/**
 * Set or change the address of a person's page (`/details/@name`).
 *
 * - The first choice is free; after that, one change every {@link HANDLE_CHANGE_DAYS} days.
 * - An address someone used before is never given to anyone else, so an old link can never
 *   start showing a different person. Its former holder may take it back.
 * - The old address keeps working: it leads to the new one (see `currentHandleFor`).
 */
export async function setHandle(
  userId: string,
  wanted: string,
  prisma: PrismaClient = getPrisma(),
  now: Date = new Date(),
): Promise<HandleResult> {
  const username = normalizeUsername(wanted);
  const invalid = validateUsername(username);
  if (invalid) return { ok: false, status: 400, error: invalid };
  try {
    return await prisma.$transaction(async (tx) => {
      const me = await tx.user.findUnique({ where: { id: userId }, select: { username: true } });
      if (!me) return { ok: false, status: 404, error: 'Account not found.' } as const;
      if (me.username === username) return { ok: true, changed: false } as const;

      // One decision at a time per address — the wanted one AND the one being given up — so a
      // person taking an address and its holder leaving it at the same moment cannot both win
      // (the "in use" and "used before" checks live in two tables). Always in the same order.
      for (const h of [username, me.username].filter((v): v is string => Boolean(v)).sort()) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`handle:${h}`}, 0))`;
      }
      // Re-read after waiting: the holder may have changed while we queued.
      const fresh = await tx.user.findUnique({ where: { id: userId }, select: { username: true } });
      if (fresh?.username !== me.username) return { ok: false, status: 409, error: 'Please try again.' } as const;

      const retired = await tx.retiredHandle.findUnique({ where: { handle: username } });
      if (retired && retired.userId !== userId) return { ok: false, status: 409, error: TAKEN } as const;

      if (me.username) {
        const last = await tx.retiredHandle.findFirst({
          where: { userId },
          orderBy: { retiredAt: 'desc' },
          select: { retiredAt: true },
        });
        if (last) {
          const again = new Date(last.retiredAt.getTime() + HANDLE_CHANGE_DAYS * 86_400_000);
          if (again > now) {
            return {
              ok: false,
              status: 429,
              error: `You changed the address of your page recently. You can change it again from ${again.toISOString().slice(0, 10)}.`,
            } as const;
          }
        }
      }
      // The condition on the old value means two requests at once cannot both win.
      const done = await tx.user.updateMany({
        where: { id: userId, username: me.username },
        data: { username },
      });
      if (done.count === 0) return { ok: false, status: 409, error: 'Please try again.' } as const;
      if (retired) await tx.retiredHandle.delete({ where: { handle: username } });
      if (me.username) {
        await tx.retiredHandle.upsert({
          where: { handle: me.username },
          create: { handle: me.username, userId, retiredAt: now },
          update: { userId, retiredAt: now },
        });
      }
      return { ok: true, changed: true } as const;
    });
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'P2002') return { ok: false, status: 409, error: TAKEN };
    return { ok: false, status: 502, error: 'Your changes could not be saved right now. Please try again.' };
  }
}

/** Whether a name was someone's page address before (so a new account may not take it). */
export async function isRetiredHandle(handle: string, prisma: PrismaClient = getPrisma()): Promise<boolean> {
  return Boolean(await prisma.retiredHandle.findUnique({ where: { handle }, select: { handle: true } }));
}

/** Where an old page address leads now: its former holder's current address, if they have one. */
export async function currentHandleFor(
  oldHandle: string,
  prisma: PrismaClient = getPrisma(),
): Promise<string | null> {
  const handle = normalizeUsername(oldHandle);
  if (!handle) return null;
  const row = await prisma.retiredHandle.findUnique({
    where: { handle },
    select: { user: { select: { username: true } } },
  });
  return row?.user?.username ?? null;
}
