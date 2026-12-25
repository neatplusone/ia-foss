/**
 * Create the first administrator (or change an existing account's role) from the server's command
 * line — the way an archive gets its first account, since sign-up is closed in self-host mode and
 * nobody can grant roles before an admin exists.
 *
 *   create-admin <email> [--role admin|moderator|uploader|viewer] [--reset-password]
 *
 * New account: created verified, with the given role and a password taken from IA_NEW_PASSWORD or
 * generated and printed ONCE. Existing account: only its role changes, unless --reset-password is
 * given. Running this needs shell access to the server and its database settings, which is the
 * authority it relies on; it is not reachable over the network.
 *
 * The password is stored exactly as the sign-in library stores it (scrypt N=16384 r=16 p=1, 64-byte
 * key, `saltHex:keyHex`, see @better-auth/utils/password) so the normal log-in form accepts it.
 */
import { randomBytes, scrypt } from 'node:crypto';
import { getPrisma } from '@ia-foss/db';

const ROLES = ['owner', 'admin', 'moderator', 'uploader', 'viewer'] as const;
type Role = (typeof ROLES)[number];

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

export interface Args {
  email: string;
  /** Undefined = not said: owner when the archive has no owner yet, otherwise admin. */
  role?: Role;
  resetPassword: boolean;
}

export function parseArgs(argv: string[]): Args | string {
  let email = '';
  let role: Role | undefined;
  let resetPassword = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === '--reset-password') resetPassword = true;
    else if (a === '--role') {
      const r = argv[(i += 1)];
      if (!ROLES.includes(r as Role)) return `--role must be one of: ${ROLES.join(', ')}`;
      role = r as Role;
    } else if (a.startsWith('-')) return `unknown option ${a}`;
    else if (email) return 'give one email address';
    else email = a.trim().toLowerCase();
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return 'usage: create-admin <email> [--role owner|admin|moderator|uploader|viewer] [--reset-password]';
  }
  return { email, role, resetPassword };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (typeof args === 'string') {
    console.error(args);
    return 2;
  }
  const prisma = getPrisma();
  // An empty value (how compose passes an unset variable) means "generate one".
  const supplied = process.env.IA_NEW_PASSWORD || undefined;
  if (supplied !== undefined && supplied.length < 12) {
    console.error('IA_NEW_PASSWORD must be at least 12 characters.');
    return 2;
  }
  const existing = await prisma.user.findUnique({ where: { email: args.email } });
  // An archive needs an owner: the first account made here becomes one unless told otherwise.
  const owners = await prisma.user.count({ where: { role: 'owner' } });
  const role: Role = args.role ?? (owners === 0 ? 'owner' : 'admin');
  if (existing?.role === 'owner' && role !== 'owner' && owners <= 1) {
    console.error(`${existing.email} is the only owner. Make another account an owner first (--role owner).`);
    return 2;
  }
  const setPassword = !existing || args.resetPassword;
  const password = setPassword ? (supplied ?? randomBytes(18).toString('base64url')) : '';
  const hash = setPassword ? await hashPassword(password) : '';

  // One transaction: an account is never left promoted with its old password still valid, or
  // with a new password while an old session survives.
  await prisma.$transaction(async (tx) => {
    // The same lock as the Users screen: a change made there at this moment is waited for.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'account-admin'}, 0))`;
    if (!existing) {
      const u = await tx.user.create({
        data: { email: args.email, name: args.email.split('@')[0]!, emailVerified: true, role },
      });
      await tx.account.create({
        data: { userId: u.id, accountId: u.id, providerId: 'credential', password: hash },
      });
      return;
    }
    await tx.user.update({ where: { id: existing.id }, data: { role } });
    if (existing.role !== role) {
      await tx.auditLog.create({
        data: {
          actor: 'command line',
          action: 'account.role',
          target: existing.id,
          detail: { email: existing.email, from: existing.role, to: role, source: 'cli' },
        },
      });
    }
    if (!args.resetPassword) return;
    const account = await tx.account.findFirst({
      where: { userId: existing.id, providerId: 'credential' },
    });
    if (account) await tx.account.update({ where: { id: account.id }, data: { password: hash } });
    else {
      await tx.account.create({
        data: { userId: existing.id, accountId: existing.id, providerId: 'credential', password: hash },
      });
    }
    // Sign every device out: whoever held the old password must not keep a session.
    await tx.session.deleteMany({ where: { userId: existing.id } });
  });

  if (!existing) console.log(`Created ${args.email} with role ${role}.`);
  else console.log(`${existing.email} already existed; its role is now ${role} (was ${existing.role}).`);
  if (setPassword) {
    if (supplied) console.log('Password set from IA_NEW_PASSWORD.');
    else console.log(`Password (shown once, change it after logging in): ${password}`);
    if (existing) console.log('Existing sessions for this account were signed out.');
  }
  return 0;
}

// Run only as a script (the test file imports the helpers).
if (process.argv[1] && /create-admin\.[cm]?[tj]s$/.test(process.argv[1])) {
  main()
    .then(async (code) => {
      await getPrisma().$disconnect();
      process.exit(code);
    })
    .catch(async (err) => {
      console.error(err instanceof Error ? err.message : err);
      await getPrisma().$disconnect();
      process.exit(1);
    });
}
