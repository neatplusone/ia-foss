/**
 * Role-based authorization helpers (Phase 6, slice g — roles + moderation). SERVER ONLY (imports
 * the Prisma client).
 *
 * The reusable `requireRole(...)` gate is shared by the moderation queue page and the
 * `/api/moderation` route: an anonymous or under-privileged caller gets `null` (the caller then
 * 403s / redirects). It resolves the AUTHORITATIVE role from `auth.user.role` in the DB — NOT the
 * possibly-stale `session.user.role` claim — so a freshly-granted (or revoked) role takes effect
 * without the user re-authenticating. `auth.user.role` is the global `Role` enum
 * (admin|moderator|uploader|viewer), distinct from `Membership.role` (per-org tenancy).
 */
import { getPrisma } from '@ia-foss/db';
import type { PrismaClient } from '@ia-foss/db';
import { getSession } from './session';

export type GlobalRole = 'owner' | 'admin' | 'moderator' | 'uploader' | 'viewer';

/** The roles allowed to use the moderation queue + its actions (uphold/reject/revert). */
export const MODERATION_ROLES: readonly GlobalRole[] = ['owner', 'admin', 'moderator'];
/** Owners and administrators: the Users screen, imports. */
export const ADMIN_ROLES: readonly GlobalRole[] = ['owner', 'admin'];

export interface Principal {
  userId: string;
  role: GlobalRole;
  email: string | null;
  /** Given the import permission on the Users screen (staff do not need it). */
  mayImport?: boolean;
}

/** True when `role` is one of `allowed`. Pure — unit-testable without a session/DB. */
export function hasRole(role: string | null | undefined, allowed: readonly string[]): boolean {
  return role != null && allowed.includes(role);
}

/**
 * The current principal (signed-in user id + authoritative global role), or null when signed out
 * or the user row is gone. Reads the role from the DB so it is never a stale session claim.
 */
export async function getPrincipal(prisma: PrismaClient = getPrisma()): Promise<Principal | null> {
  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId) return null;
  const row = await prisma.user.findUnique({
    where: { id: userId },
    select: { role: true, mayImport: true, emailVerified: true },
  });
  if (!row) return null;
  return {
    userId,
    role: row.role as GlobalRole,
    email: session?.user?.email ?? null,
    mayImport: row.mayImport === true && row.emailVerified === true,
  };
}

/**
 * The current principal IFF they hold one of `allowed`, else null. The single gate both the
 * moderation page and the moderation route call; a non-match (anon / viewer / uploader) yields null
 * so the caller renders a 403 / redirect and never performs a privileged action.
 */
export async function requireRole(
  allowed: readonly string[],
  prisma: PrismaClient = getPrisma(),
): Promise<Principal | null> {
  const principal = await getPrincipal(prisma);
  if (!principal || !hasRole(principal.role, allowed)) return null;
  return principal;
}

/**
 * The current principal IFF they may import from archive.org: an owner or administrator, or an
 * account that was given the import permission. Else null.
 */
export async function requireImporter(prisma: PrismaClient = getPrisma()): Promise<Principal | null> {
  const principal = await getPrincipal(prisma);
  if (!principal) return null;
  return hasRole(principal.role, ADMIN_ROLES) || principal.mayImport === true ? principal : null;
}
