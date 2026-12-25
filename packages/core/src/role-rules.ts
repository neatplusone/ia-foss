/**
 * Who may do what with accounts. Pure rules, shared by the web app, the items service and the
 * command-line tool so they cannot drift apart.
 *
 *   owner      everything an administrator can, plus: make or unmake administrators and owners
 *   admin      run the archive; set moderator / member on ordinary accounts
 *   moderator  the moderation screens
 *   uploader   an ordinary member ("viewer" is a member who has not been verified yet)
 *
 * There can be several owners. The last one can never be demoted or deleted.
 */
import type { Role } from './domain.js';

/** Owner, administrator or moderator: the people running the archive. */
export function isStaffRole(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin' || role === 'moderator';
}

/** Owner or administrator. */
export function isAdminRole(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export const STAFF_ROLES: readonly Role[] = ['owner', 'admin', 'moderator'];
export const ADMIN_ROLES: readonly Role[] = ['owner', 'admin'];

/** The roles that can be GIVEN on the Users screen (viewer is only ever a starting state). */
export const ASSIGNABLE_ROLES: readonly Role[] = ['owner', 'admin', 'moderator', 'uploader'];

export const ROLE_LABEL: Record<string, string> = {
  owner: 'Owner',
  admin: 'Administrator',
  moderator: 'Moderator',
  uploader: 'Member',
  viewer: 'Member (not verified)',
};

export interface RoleActor {
  id: string;
  role: string;
}

/**
 * Whether `actor` may touch `target`'s account at all (role, permissions). Returns a sentence
 * for the person when not, else null.
 */
export function accountChangeProblem(actor: RoleActor, target: RoleActor): string | null {
  if (!isAdminRole(actor.role)) return 'Only administrators and owners can manage accounts.';
  if (isAdminRole(target.role) && actor.role !== 'owner') {
    return 'Only an owner can change an administrator or an owner.';
  }
  return null;
}

/**
 * Whether `actor` may give `target` the role `next`. `owners` is how many owners exist now.
 * Returns a sentence for the person when not, else null.
 */
export function roleChangeProblem(
  actor: RoleActor,
  target: RoleActor,
  next: string,
  owners: number,
): string | null {
  const basic = accountChangeProblem(actor, target);
  if (basic) return basic;
  if (actor.id === target.id) return 'You cannot change your own role. Ask another owner.';
  if (!(ASSIGNABLE_ROLES as readonly string[]).includes(next)) return 'Choose a role from the list.';
  if (isAdminRole(next) && actor.role !== 'owner') {
    return 'Only an owner can make someone an administrator or an owner.';
  }
  if (target.role === 'owner' && next !== 'owner' && owners <= 1) {
    return 'This is the only owner. Make someone else an owner first.';
  }
  return null;
}
