/**
 * An administrator makes an account for someone. SERVER ONLY.
 *
 * For archives where people cannot sign up themselves (the usual home set-up), and for adding a
 * helper anywhere. The new account gets a password made here and shown once to the administrator,
 * who passes it on; the person changes it in Account settings. Nothing is emailed, so this works
 * without a mail server.
 *
 * Runs under the same lock as every other change to accounts, re-reads the person acting inside
 * it, and writes the audit record in the same transaction. Only "Member" and "Moderator" can be
 * made here; administrators and owners are made by changing a role afterwards, where the stricter
 * rules for those roles already live.
 */
import { randomInt } from 'node:crypto';
import { getPrisma } from '@ia-foss/db';
import type { PrismaClient } from '@ia-foss/db';
import { hashPassword } from './first-setup';

export type NewAccountInput = { email: string; name: string; role: 'uploader' | 'moderator' };

export function checkNewAccount(raw: Record<string, unknown>): string | NewAccountInput {
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const email = text(raw.email).toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'Enter the person’s email address.';
  const name = text(raw.name).slice(0, 80) || email.split('@')[0]!;
  const role = raw.role === 'moderator' ? 'moderator' : 'uploader';
  return { email, name, role };
}

// No look-alikes (0/O, 1/l/I), so it can be read out or copied from paper.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function makePassword(pick: (n: number) => number = (n) => randomInt(n)): string {
  const part = () => Array.from({ length: 5 }, () => ALPHABET[pick(ALPHABET.length)]).join('');
  return `${part()}-${part()}-${part()}-${part()}`; // 20 of 54 symbols: about 115 bits
}

export type CreateResult =
  | { ok: true; password: string; email: string }
  | { ok: false; error: string; status: number };

export async function createAccountByAdmin(
  actorId: string,
  input: NewAccountInput,
  prisma: PrismaClient = getPrisma(),
): Promise<CreateResult> {
  const password = makePassword();
  const hash = await hashPassword(password);
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'account-admin'}, 0))`;
      const actor = await tx.user.findUnique({ where: { id: actorId }, select: { id: true, role: true, email: true } });
      if (!actor || (actor.role !== 'owner' && actor.role !== 'admin')) {
        return { ok: false, error: 'Only administrators and owners can make accounts.', status: 403 } as const;
      }
      if (await tx.user.findUnique({ where: { email: input.email }, select: { id: true } })) {
        return { ok: false, error: 'There is already an account with that email address.', status: 409 } as const;
      }
      const u = await tx.user.create({
        // Verified: the administrator vouches for the address, and no mail is sent to prove it.
        data: { email: input.email, name: input.name, emailVerified: true, role: input.role },
      });
      await tx.account.create({
        data: { userId: u.id, accountId: u.id, providerId: 'credential', password: hash },
      });
      await tx.auditLog.create({
        data: { actor: actor.id, action: 'account.create', target: u.id, detail: { email: u.email, by: actor.email, role: input.role } },
      });
      return { ok: true, password, email: u.email } as const;
    });
  } catch (err) {
    // two administrators adding the same address at once: the second is told it exists
    if ((err as { code?: string })?.code === 'P2002') {
      return { ok: false, error: 'There is already an account with that email address.', status: 409 };
    }
    throw err;
  }
}
