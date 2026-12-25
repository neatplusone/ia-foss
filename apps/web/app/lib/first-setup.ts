/**
 * Creating the first account from the browser. SERVER ONLY.
 *
 * A new archive has no accounts. The person who installed it can make the first one (an owner)
 * with the `create-admin` command, or — when they put a setup code in the settings — on the
 * `/setup` page. The page works only while there are NO accounts at all, and only with that code,
 * so it closes by itself the moment the first account exists.
 *
 *   IA_SETUP_CODE   a secret of at least 16 characters. Unset: the page is off.
 */
import { randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { getPrisma } from '@ia-foss/db';
import type { PrismaClient } from '@ia-foss/db';

type Env = Record<string, string | undefined>;

export function setupCode(env: Env = process.env): string | null {
  const code = (env.IA_SETUP_CODE ?? '').trim();
  return code.length >= 16 ? code : null;
}

export function codeMatches(given: string, code: string): boolean {
  const h = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(h(given), h(code));
}

/** The same password format the sign-in code reads (see apps/api/scripts/create-admin.ts). */
export function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize('NFKC'),
      salt,
      64,
      { N: 16384, r: 16, p: 1, maxmem: 128 * 16384 * 16 * 2 },
      (err, key) => (err ? reject(err) : resolve(`${salt}:${key.toString('hex')}`)),
    );
  });
}

export async function hasAccounts(prisma: PrismaClient = getPrisma()): Promise<boolean> {
  return (await prisma.user.count()) > 0;
}

export function checkSetupInput(raw: Record<string, unknown>): string | { email: string; password: string; name: string } {
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const email = text(raw.email).toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'Enter your email address.';
  const password = typeof raw.password === 'string' ? raw.password : '';
  if (password.length < 12) return 'Choose a password of at least 12 characters.';
  if (password.length > 128) return 'That password is too long (128 characters at most).';
  const name = text(raw.name).slice(0, 80) || email.split('@')[0]!;
  return { email, password, name };
}

// Wrong codes are counted for the whole site: nobody should be able to try many.
const WINDOW_MS = 10 * 60_000;
const MAX_WRONG = 5;
let wrong: number[] = [];
export function tooManyWrongCodes(now = Date.now()): boolean {
  wrong = wrong.filter((t) => now - t < WINDOW_MS);
  return wrong.length >= MAX_WRONG;
}
export function noteWrongCode(now = Date.now()): void {
  wrong.push(now);
}
export function resetWrongCodes(): void {
  wrong = [];
}

/** Makes the owner. False when an account already exists (someone else was first). */
export async function createFirstOwner(
  input: { email: string; password: string; name: string },
  prisma: PrismaClient = getPrisma(),
): Promise<boolean> {
  const hash = await hashPassword(input.password);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'account-admin'}, 0))`;
    if ((await tx.user.count()) > 0) return false;
    const u = await tx.user.create({
      data: { email: input.email, name: input.name, emailVerified: true, role: 'owner' },
    });
    await tx.account.create({
      data: { userId: u.id, accountId: u.id, providerId: 'credential', password: hash },
    });
    await tx.auditLog.create({
      data: { actor: u.id, action: 'account.role', target: u.id, detail: { email: u.email, from: null, to: 'owner', source: 'setup page' } },
    });
    return true;
  });
}
